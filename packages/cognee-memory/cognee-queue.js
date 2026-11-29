/**
 * cognee 写入必达队列：WAL 先落盘 + 指数退避补写（封顶不放弃）。
 *
 * - submit(text)：WAL append（先落盘）→ 立即 addFn → 成功移除 WAL 行返回 'written'；
 *   失败保留行并调度退避重试，返回 'queued'；WAL 写失败直接 'failed'
 *   （唯一允许丢记忆的路径——此时连持久化都没成功）。
 * - 补写串行（并发 1）：所有 add（含 submit 的首写）都过同一条串行链，
 *   任一时刻最多一个 add 在途；重试链运行期间不叠加新 setTimeout（在途防抖）。
 * - 重启自愈：构造时从 queueFile 恢复未完成条目并续跑重试链；
 *   已有 attempts 的条目按其 attempts 选退避档。
 * - 已知接受的风险（Mild，不去重）：add 成功后、WAL 移除前崩溃 → 重放产生
 *   重复记忆条目（cognee append-only，可接受）。
 * - timers 注入 { setTimeout, clearTimeout, Date }（默认全局，测试手动推进）。
 */

import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const DEFAULT_BACKOFF_MS = [30000, 120000, 600000, 1800000]

let seq = 0
function lineId() {
  return `q-${Date.now()}-${(seq += 1).toString(36)}`
}

export function createCogneeWriteQueue(opts = {}) {
  const queueFile = opts.queueFile
  if (!queueFile) throw new Error('createCogneeWriteQueue: queueFile 必填')
  const addFn = opts.addFn
  if (typeof addFn !== 'function') throw new Error('createCogneeWriteQueue: addFn 必填')
  const backoffMs = Array.isArray(opts.backoffMs) && opts.backoffMs.length > 0 ? opts.backoffMs : DEFAULT_BACKOFF_MS
  const timers = opts.timers ?? { setTimeout, clearTimeout, Date }
  const onAttempt = typeof opts.onAttempt === 'function' ? opts.onAttempt : null

  /** WAL 里的未完成条目（插入序 = 入队序）。 */
  const pending = new Map() // id -> entry
  let lastError = null
  let disposed = false

  // 串行链：submit 首写与退避补写都挂在这条链上，天然并发 1。
  let chain = Promise.resolve()
  let passQueued = false // 防抖：已有一次"全量补写 pass"在链上排队/运行
  let retryPending = false // 已有一个退避定时器待触发（在途防抖）
  let retryTimer = null

  function backoffFor(attempts) {
    const idx = Math.min(Math.max(attempts - 1, 0), backoffMs.length - 1)
    return backoffMs[idx]
  }

  /** 把 job 追加到串行链尾，返回 job 的结果。 */
  function enqueue(job) {
    const run = chain.then(job)
    chain = run.then(() => {}, () => {})
    return run
  }

  // WAL 文件 IO 单通道：append 与 rewrite（含 rename）互斥排队，
  // 结构性消除"rename 旧快照覆盖在途 append 的新行"的丢失窗口。
  let walIO = Promise.resolve()
  function enqueueWalIO(job) {
    const run = walIO.then(job)
    walIO = run.then(() => {}, () => {})
    return run
  }

  // 构造时先建父目录（生产默认路径 ~/.dsh/... 不存在），且排在 WAL IO 队首：
  // 之后任何 append 都在 mkdir 之后执行；mkdir 失败不抛出，submit 会诚实 'failed'。
  enqueueWalIO(() => mkdir(dirname(queueFile), { recursive: true }).catch(() => {}))

  const beforeRename = typeof opts.beforeRename === 'function' ? opts.beforeRename : null

  function appendWalNow(entry) {
    // 只落持久化字段（walReady 是运行期 Promise，不进文件）
    return appendFile(queueFile, JSON.stringify({ id: entry.id, text: entry.text, attempts: entry.attempts }) + '\n', 'utf8')
  }

  function appendWal(entry) {
    return enqueueWalIO(() => appendWalNow(entry))
  }

  /** 重写整个 WAL（原子：临时文件 + rename），只保留仍待写的条目。 */
  function rewriteWal() {
    // 与 append 同通道互斥：本 job 执行期间不会有新 append 落盘（新 append 排在本 job 之后）。
    return enqueueWalIO(async () => {
      const entries = [...pending.values()]
      // 等齐在途的 WAL append，避免重写时漏掉还没刷盘的条目。
      await Promise.all(entries.map((entry) => entry.walReady ?? Promise.resolve(true)))
      const lines = [...pending.values()].map((entry) =>
        JSON.stringify({ id: entry.id, text: entry.text, attempts: entry.attempts }),
      )
      if (lines.length === 0) {
        try {
          await unlink(queueFile)
        } catch {
          /* 文件本就不存在，视作清空成功 */
        }
        return
      }
      const tmpFile = `${queueFile}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
      await writeFile(tmpFile, lines.join('\n') + '\n', 'utf8')
      if (beforeRename) await beforeRename() // 测试时序钩子（默认无）
      await rename(tmpFile, queueFile)
    })
  }

  function notify(entry, ok, error) {
    if (!onAttempt) return
    try {
      onAttempt({
        id: entry.id,
        ok,
        attempts: entry.attempts,
        error: error ? String(error?.message ?? error) : undefined,
      })
    } catch {
      /* 回调绝不影响队列本身 */
    }
  }

  /** 尝试写一条。成功：移除 WAL 行；失败：attempts++ 并调度退避。绝不抛出。 */
  async function attemptOnce(entry) {
    try {
      await addFn(entry.text)
    } catch (error) {
      entry.attempts += 1
      lastError = error instanceof Error ? error.message : String(error)
      notify(entry, false, error)
      scheduleRetry(entry)
      return false
    }
    pending.delete(entry.id)
    try {
      await rewriteWal()
    } catch (error) {
      // 条目已写进 Cognee，只是本地 WAL 清不掉：下次重放会重复（已知风险），不丢数据。
      lastError = error instanceof Error ? error.message : String(error)
    }
    notify(entry, true)
    return true
  }

  function scheduleRetry(entry) {
    if (disposed || retryPending) return // 在途防抖：已有待触发的退避定时器就不再叠加
    retryPending = true
    const ms = backoffFor(entry.attempts)
    retryTimer = timers.setTimeout(() => {
      retryTimer = null
      retryPending = false
      runChain()
    }, ms)
  }

  /** 全量补写 pass：按入队序逐条尝试当前所有待写条目。 */
  function runChain() {
    if (disposed || passQueued) return
    passQueued = true
    void enqueue(async () => {
      try {
        for (const entry of [...pending.values()]) {
          if (disposed) break
          await attemptOnce(entry)
        }
      } finally {
        passQueued = false
        // 队列清空就没必要留着退避定时器空转（也让进程能干净退出）。
        if (pending.size === 0 && retryTimer) {
          timers.clearTimeout(retryTimer)
          retryTimer = null
          retryPending = false
        }
      }
    })
  }

  /** 构造时恢复 WAL 里的未完成条目并立即续跑重试链。 */
  async function recover() {
    let raw
    try {
      raw = await readFile(queueFile, 'utf8')
    } catch {
      return // 没有文件 = 没有待补写条目
    }
    const seen = new Set()
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const item = JSON.parse(line)
        if (!item || typeof item.text !== 'string' || seen.has(item.id)) continue
        seen.add(item.id)
        const id = String(item.id ?? lineId())
        if (pending.has(id)) continue
        pending.set(id, {
          id,
          text: item.text,
          attempts: Number.isFinite(item.attempts) && item.attempts > 0 ? Math.trunc(item.attempts) : 0,
          walReady: Promise.resolve(true),
        })
      } catch {
        /* 坏行跳过，不影响其它行 */
      }
    }
    if (pending.size > 0) runChain()
  }

  async function submit(text) {
    const entry = { id: lineId(), text: String(text ?? ''), attempts: 0, walReady: null }
    // 先同步占位保住入队序，WAL 落盘后再真正尝试 add（铁律：先落盘后写）。
    pending.set(entry.id, entry)
    entry.walReady = appendWal(entry).then(
      () => true,
      (error) => {
        pending.delete(entry.id)
        lastError = error instanceof Error ? error.message : String(error)
        return false
      },
    )
    if (disposed) return 'queued' // dispose 后只保证 WAL 在，由下次构造恢复
    return enqueue(async () => {
      if (!(await entry.walReady)) return 'failed' // WAL 写失败（唯一允许丢的路径）
      return (await attemptOnce(entry)) ? 'written' : 'queued'
    })
  }

  /** 立即逐条尝试补写，返回补写后剩余条数。 */
  async function flush() {
    runChain()
    await chain
    return pending.size
  }

  function size() {
    return pending.size
  }

  function dispose() {
    disposed = true
    if (retryTimer) {
      timers.clearTimeout(retryTimer)
      retryTimer = null
    }
    passQueued = true // 阻断后续补写 pass
    // 冲刷待写 WAL：当前 pending 原样刷回文件（重启后可恢复）。
    rewriteWal().catch(() => {})
  }

  void recover().catch(() => {})

  return { submit, flush, size, dispose }
}

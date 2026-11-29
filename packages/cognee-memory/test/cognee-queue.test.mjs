/**
 * Task 2 单测：cognee 写入必达队列（WAL + 指数退避补写）。
 *
 * 七剧本：
 *   ① 立即成功 → 'written' 且 WAL 清空
 *   ② 拒网 → 'queued' → 推进退避 → add 恢复 → 自动补写 → WAL 清空
 *   ③ 连续失败退避封顶不放弃
 *   ④ 进程重启恢复（新实例从同 queueFile 续跑）
 *   ⑤ WAL 写失败 → 'failed'
 *   ⑥ dispose 清定时器
 *   ⑦ 串行并发 1（同时 submit 两条 → 逐条补写）
 *
 * addFn 用可编程 stub（本模块单元测试粒度，不走真 HTTP）；
 * timers 注入手动推进，不真等 30s。
 *
 * 已知接受的风险（Mild，不去重）：add 成功后、WAL 移除前崩溃 → 重放产生重复
 * 记忆条目（cognee append-only）。剧本④重启续跑正是该窗口的体现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCogneeWriteQueue } from '../cognee-queue.js'

/* ---------------- 可注入 timers：手动推进的假钟 ---------------- */

function createFakeTimers() {
  let now = 1_000_000
  let seq = 0
  let pending = new Map() // id -> { fn, at }
  const timers = {
    Date: { now: () => now },
    setTimeout(fn, ms) {
      const id = ++seq
      pending.set(id, { fn, at: now + Math.max(0, ms) })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
  }
  return {
    timers,
    advance(ms) {
      now += ms
      const due = [...pending.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at)
      const fired = due
      pending = new Map([...pending.entries()].filter(([id]) => !due.some(([did]) => did === id)))
      for (const [, t] of fired) t.fn()
      return fired.length
    },
    pendingCount() {
      return pending.size
    },
  }
}

/** 可编程 addFn stub：按队列消费剧本（throw 或 resolve）。 */
function createAddStub() {
  const calls = []
  const script = []
  return {
    calls,
    /** enqueue 下一次行为：'ok' 或 Error；未编排默认 'ok' */
    next(behavior) {
      script.push(behavior)
    },
    async add(text) {
      calls.push(text)
      const b = script.length > 0 ? script.shift() : 'ok'
      if (b === 'ok') return {}
      throw b instanceof Error ? b : new Error(String(b))
    },
  }
}

async function tempQueueFile() {
  const dir = await mkdtemp(join(tmpdir(), 'cognee-queue-test-'))
  return { dir, queueFile: join(dir, 'cognee.jsonl') }
}

async function readWal(queueFile) {
  try {
    const raw = await readFile(queueFile, 'utf8')
    return raw.split('\n').filter((line) => line.trim())
  } catch {
    return []
  }
}

/** dispose 的 WAL 冲刷是异步的：与测试清理竞态会 ENOTEMPTY，稍等重试。 */
async function cleanupDir(dir) {
  for (let i = 0; i < 20; i++) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await tick()
    }
  }
  await rm(dir, { recursive: true, force: true })
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

/* ---------------- ① 立即成功 ---------------- */

test('剧本① submit 立即成功 → written 且 WAL 清空', async () => {
  const { queueFile } = await tempQueueFile()
  const add = createAddStub()
  const attempts = []
  const q = createCogneeWriteQueue({
    queueFile,
    addFn: (t) => add.add(t),
    onAttempt: (info) => attempts.push(info),
  })
  const result = await q.submit('记忆一条')
  assert.equal(result, 'written')
  await tick()
  assert.deepEqual(add.calls, ['记忆一条'])
  assert.deepEqual(await readWal(queueFile), [], 'WAL 应已清空')
  assert.equal(q.size(), 0)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0].ok, true)
  q.dispose()
  await cleanupDir(join(queueFile, '..'))
})

/* ---------------- ② 拒网 → queued → 退避 → 恢复 → 自动补写 ---------------- */

test('剧本② 拒网 queued → 推进退避 → 恢复自动补写 → WAL 清空', async () => {
  const { queueFile } = await tempQueueFile()
  const add = createAddStub()
  add.next(new Error('ECONNREFUSED'))
  const fake = createFakeTimers()
  const attempts = []
  const q = createCogneeWriteQueue({
    queueFile,
    addFn: (t) => add.add(t),
    timers: fake.timers,
    onAttempt: (info) => attempts.push(info),
  })
  const result = await q.submit('要补写的记忆')
  assert.equal(result, 'queued')
  assert.deepEqual(add.calls, ['要补写的记忆'])
  assert.equal(q.size(), 1, 'WAL 里应有一条待补写')
  assert.equal(fake.pendingCount(), 1, '已调度一次退避重试')

  // 第一次重试仍失败（退避 30s 档），attempts++ 重新调度
  add.next(new Error('ECONNREFUSED'))
  fake.advance(30000)
  await tick()
  assert.equal(add.calls.length, 2)
  assert.equal(fake.pendingCount(), 1, '应按下一档重新调度')

  // 服务恢复 → 自动补写成功 → WAL 清空
  fake.advance(120000)
  await tick()
  assert.deepEqual(add.calls, ['要补写的记忆', '要补写的记忆', '要补写的记忆'])
  assert.deepEqual(await readWal(queueFile), [], '补写成功后 WAL 清空')
  assert.equal(q.size(), 0)
  const fails = attempts.filter((a) => !a.ok)
  const oks = attempts.filter((a) => a.ok)
  assert.equal(fails.length, 2)
  assert.equal(oks.length, 1)
  q.dispose()
  await cleanupDir(join(queueFile, '..'))
})

/* ---------------- ③ 连续失败封顶不放弃 ---------------- */

test('剧本③ 连续失败：退避封顶在最后一档，永不放弃', async () => {
  const { queueFile } = await tempQueueFile()
  const add = createAddStub()
  for (let i = 0; i < 20; i++) add.next(new Error('still down'))
  const fake = createFakeTimers()
  const q = createCogneeWriteQueue({
    queueFile,
    addFn: (t) => add.add(t),
    timers: fake.timers,
    backoffMs: [10, 20, 40],
  })
  await q.submit('x')
  const intervals = []
  for (let i = 0; i < 8; i++) {
    const before = fake.pendingCount()
    if (before === 0) break
    // 先只推进很小步，读出当前档位（用探测：不断推进直到触发一次）
    let fired = 0
    let stepped = 0
    while (fired === 0 && stepped < 1000) {
      stepped += 10
      fired = fake.advance(10)
    }
    intervals.push(stepped)
    await tick()
  }
  // 档位应为 10,20,40,40,40,...（封顶不放弃）
  assert.ok(intervals.length >= 4, '应持续重试至少 4 轮')
  assert.equal(intervals[0], 10)
  assert.equal(intervals[1], 20)
  for (let i = 2; i < intervals.length; i++) {
    assert.equal(intervals[i], 40, `第 ${i} 轮之后应封顶在最后一档`)
  }
  assert.equal(add.calls.length, 1 + intervals.length, '首轮 + 每轮重试都在调 addFn')
  assert.equal(await readWal(queueFile).then((l) => l.length), 1, '条目保留在 WAL')
  assert.equal(q.size(), 1)
  q.dispose()
  await cleanupDir(join(queueFile, '..'))
})

/* ---------------- ④ 重启恢复 ---------------- */

test('剧本④ 重启恢复：新实例从同 queueFile 续跑', async () => {
  const { queueFile } = await tempQueueFile()
  // 上一进程：拒网 → queued，留下 WAL
  const add1 = createAddStub()
  add1.next(new Error('down'))
  const fake1 = createFakeTimers()
  const q1 = createCogneeWriteQueue({ queueFile, addFn: (t) => add1.add(t), timers: fake1.timers })
  await q1.submit('跨重启的记忆')
  q1.dispose()
  // dispose 的 WAL 冲刷是异步的：进程重启本身有时间间隙，等它落盘再"重启"。
  // （同进程内 dispose 后零间隙重建会与之竞态——已知 Mild 竞态，见报告。）
  await new Promise((resolve) => setTimeout(resolve, 30))

  // 新进程：构造时恢复并续跑（用真实 setTimeout 便于等待）
  const add2 = createAddStub()
  const q2 = createCogneeWriteQueue({ queueFile, addFn: (t) => add2.add(t) })
  for (let i = 0; i < 50 && add2.calls.length === 0; i++) await tick()
  assert.deepEqual(add2.calls, ['跨重启的记忆'], '恢复实例应立即尝试补写')
  assert.deepEqual(await readWal(queueFile), [], '补写成功 WAL 清空')
  assert.equal(q2.size(), 0)
  q2.dispose()
  await cleanupDir(join(queueFile, '..'))
})

test('剧本④b 恢复时按已存 attempts 选退避档', async () => {
  const { queueFile } = await tempQueueFile()
  // 手工写一条 attempts=3 的 WAL 行（已失败 3 次 → 下一档应取 backoffMs[2]）
  await mkdir(join(queueFile, '..'), { recursive: true })
  await writeFile(
    queueFile,
    JSON.stringify({ id: 'r1', text: '多次失败的', attempts: 3, queuedAt: 0 }) + '\n',
    'utf8',
  )
  const add = createAddStub()
  add.next(new Error('down'))
  const fake = createFakeTimers()
  const q = createCogneeWriteQueue({
    queueFile,
    addFn: (t) => add.add(t),
    timers: fake.timers,
    backoffMs: [100, 200, 400],
  })
  await tick()
  assert.equal(add.calls.length, 1, '恢复即首试')
  // 失败后下一档 = backoffMs[min(attempts-1,last)] = backoffMs[2] = 400
  assert.equal(fake.pendingCount(), 1)
  assert.equal(fake.advance(200), 0, '200ms 不应触发（应是 400 档）')
  assert.equal(fake.advance(200), 1, '累计 400ms 触发')
  q.dispose()
  await cleanupDir(join(queueFile, '..'))
})

/* ---------------- ⑤ WAL 写失败 ---------------- */

test('剧本⑤ WAL 写失败 → failed（唯一允许丢的路径）', async () => {
  const add = createAddStub()
  const q = createCogneeWriteQueue({
    queueFile: '/proc/cognee-queue-definitely-not-writable/nonexistent/cognee.jsonl',
    addFn: (t) => add.add(t),
  })
  const result = await q.submit('会丢的')
  assert.equal(result, 'failed')
  assert.equal(add.calls.length, 0, 'WAL 落盘失败就绝不调 addFn')
  assert.equal(q.size(), 0)
  q.dispose()
})

/* ---------------- ⑥ dispose 清定时器 ---------------- */

test('剧本⑥ dispose 清全部定时器且不再补写', async () => {
  const { queueFile } = await tempQueueFile()
  const add = createAddStub()
  add.next(new Error('down'))
  const fake = createFakeTimers()
  const q = createCogneeWriteQueue({ queueFile, addFn: (t) => add.add(t), timers: fake.timers })
  await q.submit('a')
  assert.equal(fake.pendingCount(), 1)
  q.dispose()
  assert.equal(fake.pendingCount(), 0, 'dispose 应清掉退避定时器')
  fake.advance(600000)
  await tick()
  assert.equal(add.calls.length, 1, 'dispose 后不再重试')
  await cleanupDir(join(queueFile, '..'))
})

/* ---------------- ⑦ 并发 submit 串行补写 ---------------- */

test('剧本⑦ 两条并发 submit → 补写串行（并发 1）', async () => {
  const { queueFile } = await tempQueueFile()
  const order = []
  let inFlight = 0
  let maxInFlight = 0
  const addFn = async (text) => {
    inFlight += 1
    maxInFlight = Math.max(maxInFlight, inFlight)
    order.push(`start:${text}`)
    await new Promise((r) => setTimeout(r, 20))
    order.push(`end:${text}`)
    inFlight -= 1
  }
  const q = createCogneeWriteQueue({ queueFile, addFn })
  const [r1, r2] = await Promise.all([q.submit('第一条'), q.submit('第二条')])
  // 两条都成功直接写入，但首写本身也必须串行
  assert.equal(r1, 'written')
  assert.equal(r2, 'written')
  assert.equal(maxInFlight, 1, '任一时刻在途 addFn 不超过 1')
  assert.equal(order[0], 'start:第一条')
  assert.equal(order[1], 'end:第一条')
  assert.equal(order[2], 'start:第二条')
  assert.deepEqual(await readWal(queueFile), [])
  q.dispose()
  await cleanupDir(join(queueFile, '..'))
})

test('剧本⑦b 两条并发 submit 失败后逐条退避补写', async () => {  const { queueFile } = await tempQueueFile()
  const add = createAddStub()
  add.next(new Error('down'))
  add.next(new Error('down'))
  add.next(new Error('down'))
  add.next('ok')
  const fake = createFakeTimers()
  const q = createCogneeWriteQueue({
    queueFile,
    addFn: (t) => add.add(t),
    timers: fake.timers,
    backoffMs: [1000],
  })
  const [r1, r2] = await Promise.all([q.submit('甲'), q.submit('乙')])
  assert.equal(r1, 'queued')
  assert.equal(r2, 'queued')
  assert.equal(q.size(), 2)
  assert.equal(fake.pendingCount(), 1, '重试链运行期间不叠加新定时器（在途防抖）')
  fake.advance(1000)
  await tick()
  // 串行链：首轮 甲失败(down)→乙失败(down)；第一轮退避 甲失败(down)→乙成功(ok)
  assert.equal(add.calls.length, 4, '第四轮调用（乙）才成功')
  assert.equal(add.calls[3], '乙', '同轮先补写先入队的甲')
  assert.equal(fake.pendingCount(), 1, '乙成功后甲继续链上重试')
  fake.advance(1000)
  await tick()
  assert.equal(await readWal(queueFile).then((l) => l.length), 0, '全部补写完成 WAL 清空')
  assert.equal(q.size(), 0)
  q.dispose()
  await cleanupDir(join(queueFile, '..'))
})

/* ---------------- ⑧ rewrite 与并发 append 无丢失窗口（评审 Critical/Important 修复） ---------------- */

test('剧本⑧ rename 快照在途时的新 submit append 不得被吞掉', async () => {
  const { queueFile } = await tempQueueFile()
  let releaseAdd
  const addGate = new Promise((r) => (releaseAdd = r))
  let releaseRename
  let renameReached = false
  const renameGate = new Promise((r) => (releaseRename = r))
  const q = createCogneeWriteQueue({
    queueFile,
    // beforeRename 是可注入的时序钩子（同 timers 注入思路，供测试钉住 rename 窗口）
    beforeRename: () => {
      renameReached = true
      return renameGate
    },
    addFn: async (t) => {
      if (t === 'A') {
        await addGate // A 首写在途，扣住串行链；释放后成功
        return {}
      }
      throw new Error('down') // B/C 失败 → 行保留在 WAL，才能验证 rename 不吞行
    },
  })
  const pA = q.submit('A') // 首写在途（链被扣住）
  const pB = q.submit('B') // B 立即 append（WAL IO 空闲）
  await tick()
  releaseAdd() // A 成功 → 触发 rewriteWal → 卡在 beforeRename
  for (let i = 0; i < 50 && !renameReached; i++) await tick()
  assert.ok(renameReached, 'rewrite 应已推进到 rename 前')
  const pC = q.submit('C') // C 的 append 与 rewrite 的 rename 同窗并发
  releaseRename()
  assert.equal(await pA, 'written')
  assert.equal(await pB, 'queued')
  assert.equal(await pC, 'queued')
  const texts = (await readWal(queueFile)).map((l) => JSON.parse(l).text)
  assert.ok(texts.includes('B'), 'B 行必须在 WAL')
  assert.ok(texts.includes('C'), 'C 行不得被 rename 旧快照吞掉')
  assert.ok(!texts.includes('A'), 'A 已写入应被移除')
  q.dispose()
  await cleanupDir(join(queueFile, '..'))
})

/* ---------------- ⑨ queueFile 父目录不存在 → 自动 mkdir（评审 Critical 修复） ---------------- */

test('剧本⑨ queueFile 父目录不存在 → 构造时自动 mkdir，submit 诚实落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cognee-queue-test-'))
  const queueFile = join(dir, 'deep/a/b/cognee.jsonl') // 深层目录不存在
  const q = createCogneeWriteQueue({ queueFile, addFn: async () => ({}) })
  // 构造后立即 submit（钉住 mkdir 与首条 append 的顺序）
  assert.equal(await q.submit('深层路径的第一条'), 'written')
  assert.deepEqual(await readWal(queueFile), [], '成功后 WAL 清空')
  // 失败路径也要能落盘（否则排队补写无从谈起）
  const q2 = createCogneeWriteQueue({ queueFile, addFn: async () => { throw new Error('down') } })
  assert.equal(await q2.submit('深层路径的第二条'), 'queued')
  assert.equal((await readWal(queueFile)).length, 1, '拒网时 WAL 行存在')
  assert.equal(q2.size(), 1)
  q.dispose()
  q2.dispose()
  await cleanupDir(dir)
})

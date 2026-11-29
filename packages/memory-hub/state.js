/**
 * memory-hub 健康状态机 + 观测事件存储（Task 3）。
 *
 * 判定口径（M1，全局约束）：
 * - 状态只由 L1+L2 决定：已记录的 L1/L2 里任一 ok === false ⇒ down；没有失败层 ⇒ healthy。
 *   未探测过的层记为 ok:'—'，不算失败（新 provider 初始 healthy）。
 * - L3 不参与 M1 判定：markProbe 收到的 L3 结果整条忽略，面板固定显示 ok:'—'（M2/M3 接入回读）。
 * - markDegraded 为 M2/M3 预留：置 degraded + 原因（lastError）；下一次 markProbe 以 L1/L2 结论覆盖。
 * - 只有状态迁移才触发 onTransition（down→down 不触发）；事件标签：to='down' ⇒ 'down'，
 *   to='healthy' ⇒ 'recover'，to='degraded' ⇒ 'degraded'。
 * - events.jsonl 滚动保留 maxEvents（默认 200）条：append 后超过上限即整文件重写截断。
 * - state.json / events.jsonl 写盘失败一律静默降级为内存态，绝不向上抛（模块内不硬编码 console，
 *   是否记录由调用方的 logger 负责）。
 * - 不传 opts 时为纯内存态（不落盘）；默认路径常量以 DEFAULT_STATE_FILE / DEFAULT_EVENTS_FILE 导出。
 */
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 默认存储目录 ~/.dsh/memory-hub/ */
export const DEFAULT_STATE_DIR = join(homedir(), '.dsh', 'memory-hub')
export const DEFAULT_STATE_FILE = join(DEFAULT_STATE_DIR, 'state.json')
export const DEFAULT_EVENTS_FILE = join(DEFAULT_STATE_DIR, 'events.jsonl')
/** events.jsonl 滚动保留条数。 */
export const DEFAULT_MAX_EVENTS = 200

const LAYER_IDS = ['L1', 'L2', 'L3']
/** M1 参与状态判定的层；L3 不在其中。 */
const JUDGED_LAYERS = ['L1', 'L2']
/** 未探测 / M1 不判定的层的 ok 占位符（前端渲染为 —）。 */
const UNKNOWN_OK = '—'
const STATUSES = new Set(['healthy', 'degraded', 'down'])
const STATE_VERSION = 1

/* ================= 归一化工具 ================= */

function emptyLayer(ok = UNKNOWN_OK) {
  return { ok, code: null, at: null, detail: '' }
}

function emptyLayers() {
  return { L1: emptyLayer(), L2: emptyLayer(), L3: emptyLayer(UNKNOWN_OK) }
}

function cloneLayers(layers) {
  const out = {}
  for (const id of LAYER_IDS) {
    const layer = layers[id]
    out[id] = {
      ok: layer.ok,
      code: layer.code,
      at: layer.at,
      detail: layer.detail,
    }
  }
  return out
}

/** ok 只认 true / false，其余（缺失、'—'）一律视为未知。 */
function asOk(value) {
  if (value === true) return true
  if (value === false) return false
  return UNKNOWN_OK
}

function asTimestamp(value) {
  return Number.isFinite(value) ? value : null
}

function asStatus(value) {
  return STATUSES.has(value) ? value : 'healthy'
}

/** ProbeResult.layer 缺省/非法时按 L1 处理（M1 只有 L1/L2 参与判定）。 */
function normalizeLayerId(layer) {
  return layer === 'L2' || layer === 'L3' ? layer : 'L1'
}

/** 迁移事件的 event 标签（brief：to=down ⇒ 'down'，to=healthy ⇒ 'recover'）。 */
function transitionEventLabel(to) {
  if (to === 'down') return 'down'
  if (to === 'healthy') return 'recover'
  return 'degraded'
}

/** 迁移 detail：把层/错误码/错误详情串起来，便于日志流与排障。 */
function probeDetailText(result) {
  const parts = []
  if (result.layer) parts.push(String(result.layer))
  if (result.code) parts.push(String(result.code))
  if (result.detail) parts.push(String(result.detail))
  return parts.join(' ')
}

/** lastError：错误码 + 详情；两者都缺时给稳定占位，避免空字符串。 */
function probeErrorText(result) {
  const parts = []
  if (result.code) parts.push(String(result.code))
  if (result.detail) parts.push(String(result.detail))
  return parts.join(': ') || 'probe failed'
}

/** 解析 events.jsonl：坏行直接跳过（不因一行脏数据丢掉整个日志）。 */
function parseJsonl(raw) {
  const events = []
  for (const line of String(raw ?? '').split('\n')) {
    const text = line.trim()
    if (!text) continue
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) events.push(parsed)
    } catch {
      // 跳过坏行
    }
  }
  return events
}

/** 事件形状：{providerId,event,detail,at} 为底座，附加字段（layer/ok/code/latencyMs）原样保留。 */
function normalizeEvent(spec) {
  const source = spec && typeof spec === 'object' ? spec : {}
  const event = {
    providerId: String(source.providerId ?? ''),
    event: String(source.event ?? ''),
    detail: String(source.detail ?? ''),
    at: Number.isFinite(source.at) ? source.at : Date.now(),
  }
  for (const [key, value] of Object.entries(source)) {
    if (!(key in event) && value !== undefined) event[key] = value
  }
  return event
}

/** 从磁盘内容恢复 provider 记录；字段缺失/类型不对都补默认值。 */
function reviveProvider(id, raw, fallbackLayers) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const layers = fallbackLayers()
  const rawLayers = source.layers && typeof source.layers === 'object' ? source.layers : {}
  for (const layerId of LAYER_IDS) {
    const layer = rawLayers[layerId]
    if (!layer || typeof layer !== 'object') continue
    layers[layerId] = {
      ok: asOk(layer.ok),
      code: layer.code ?? null,
      at: asTimestamp(layer.at),
      detail: String(layer.detail ?? ''),
    }
  }
  // L3（M3-a）与其它层一样持久化（重启后回读结论可恢复）
  return {
    id,
    status: asStatus(source.status),
    lastCheckAt: asTimestamp(source.lastCheckAt),
    lastOkAt: asTimestamp(source.lastOkAt),
    lastError: typeof source.lastError === 'string' ? source.lastError : null,
    layers,
  }
}

/* ================= 聚合（纯函数） ================= */

/**
 * 纯函数：任一 down ⇒ down；任一 degraded ⇒ degraded；否则 healthy。
 * providers 可以是 { [id]: {status} } 也可以是 { [id]: 'down' }；非法值按 healthy 忽略。
 */
export function aggregateStatus(providers) {
  const entries =
    providers && typeof providers === 'object' ? Object.values(providers) : []
  let status = 'healthy'
  for (const entry of entries) {
    const value =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? entry.status
          : undefined
    if (value === 'down') return 'down'
    if (value === 'degraded') status = 'degraded'
  }
  return status
}

/* ================= 状态机实例 ================= */

/**
 * 创建健康状态机。
 * @param {{stateFile?: string, eventsFile?: string, maxEvents?: number}} [opts]
 *   全部可省略：省略即纯内存态（不落盘）。要让 M1 具备重启恢复能力，
 *   调用方需显式传 DEFAULT_STATE_FILE / DEFAULT_EVENTS_FILE（见 Task 5 wiring）。
 */
export function createHealthState(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const stateFile =
    typeof options.stateFile === 'string' && options.stateFile ? options.stateFile : null
  const eventsFile =
    typeof options.eventsFile === 'string' && options.eventsFile ? options.eventsFile : null
  const maxEvents =
    Number.isFinite(options.maxEvents) && options.maxEvents > 0
      ? Math.floor(options.maxEvents)
      : DEFAULT_MAX_EVENTS

  /** @type {Map<string, ReturnType<typeof reviveProvider>>} */
  const providers = new Map()
  /** @type {object[]} 时间正序（与 events.jsonl 行序一致） */
  let events = []
  /** @type {Set<(event: object) => void>} */
  const listeners = new Set()
  /** L3 miss streak（内部计数，不持久化；confirmed / no-session 清零）。 */
  const l3Streaks = new Map()
  /** 写盘串行化：state 与 events 各自一条链，避免并发写互相截断。 */
  let stateWriteChain = Promise.resolve()
  let eventsWriteChain = Promise.resolve()

  /* ---- provider 记录 ---- */

  function requireProvider(providerId) {
    const id = typeof providerId === 'string' ? providerId.trim() : ''
    if (!id) throw new TypeError('providerId 必须是非空字符串')
    let record = providers.get(id)
    if (!record) {
      record = {
        id,
        status: 'healthy',
        lastCheckAt: null,
        lastOkAt: null,
        lastError: null,
        layers: emptyLayers(),
      }
      providers.set(id, record)
    }
    return record
  }

  function describeProvider(record) {
    return {
      status: record.status,
      lastCheckAt: record.lastCheckAt,
      lastOkAt: record.lastOkAt,
      lastError: record.lastError,
      layers: cloneLayers(record.layers),
    }
  }

  /**
   * M1 判定：
   * - L1/L2 任一层 ok === false 且 code !== 'no-session' ⇒ down；
   * - 某层 code === 'no-session'（未验证，如 tdai 无活跃会话身份）不判 down，⇒ degraded；
   * - 其余 ⇒ healthy（markDegraded 仍可直接置 degraded）。
   */
  function deriveStatus(record) {
    let unverified = false
    for (const layerId of JUDGED_LAYERS) {
      const layer = record.layers[layerId]
      if (layer.ok === false && layer.code !== 'no-session') return 'down'
      if (layer.code === 'no-session') unverified = true
    }
    return unverified ? 'degraded' : 'healthy'
  }

  /* ---- 迁移 ---- */

  function setStatus(record, next, detail, at) {
    const from = record.status
    if (from === next) return false
    record.status = next
    const transition = {
      providerId: record.id,
      from,
      to: next,
      at,
      detail: String(detail ?? ''),
    }
    for (const listener of [...listeners]) {
      try {
        listener({ ...transition })
      } catch {
        // 监听器（toast 等）异常不得污染状态机
      }
    }
    appendEvent({
      providerId: record.id,
      event: transitionEventLabel(next),
      detail: transition.detail,
      at,
    })
    return true
  }

  /* ---- 事件存储 ---- */

  function queueEventsWrite(overflow, event) {
    if (!eventsFile) return
    const line = `${JSON.stringify(event)}\n`
    const full = overflow ? events.map((item) => `${JSON.stringify(item)}\n`).join('') : null
    eventsWriteChain = eventsWriteChain.then(async () => {
      try {
        await mkdir(dirname(eventsFile), { recursive: true })
        if (full === null) await appendFile(eventsFile, line, 'utf8')
        else await writeFile(eventsFile, full, 'utf8')
      } catch {
        // 写盘失败：降级内存态，不抛
      }
    })
  }

  /**
   * 追加一条观测事件。滚动保留 maxEvents 条；写盘失败只降级内存态，绝不抛出。
   * @returns {Promise<object>} 归一化后的事件
   */
  function appendEvent(spec = {}) {
    const event = normalizeEvent(spec)
    events.push(event)
    const overflow = events.length > maxEvents
    if (overflow) events = events.slice(events.length - maxEvents)
    queueEventsWrite(overflow, event)
    return eventsWriteChain.then(
      () => event,
      () => event,
    )
  }

  /**
   * 读取观测事件：配置了 eventsFile 时以文件为准（先等挂起的写盘完成），
   * 文件读不到时回退内存态。返回时间正序数组。
   */
  async function readEvents() {
    if (!eventsFile) return events.slice()
    await eventsWriteChain
    try {
      const parsed = parseJsonl(await readFile(eventsFile, 'utf8'))
      events = parsed.slice(-maxEvents)
      return events.slice()
    } catch {
      return events.slice()
    }
  }

  /* ---- state.json 存取 ---- */

  function serializeState() {
    const snapshotProviders = {}
    for (const [id, record] of providers) {
      snapshotProviders[id] = {
        status: record.status,
        lastCheckAt: record.lastCheckAt,
        lastOkAt: record.lastOkAt,
        lastError: record.lastError,
        layers: cloneLayers(record.layers),
      }
    }
    return `${JSON.stringify(
      { version: STATE_VERSION, savedAt: Date.now(), providers: snapshotProviders },
      null,
      2,
    )}\n`
  }

  function applyStatePayload(raw) {
    let parsed
    try {
      parsed = JSON.parse(String(raw ?? ''))
    } catch {
      return false
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const source =
      parsed.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)
        ? parsed.providers
        : parsed
    let restored = false
    for (const [id, record] of Object.entries(source)) {
      if (!record || typeof record !== 'object') continue
      providers.set(String(id), reviveProvider(String(id), record, emptyLayers))
      restored = true
    }
    return restored
  }

  /** 落盘 state.json；失败返回 false，不抛出。未配置 stateFile 时返回 false（纯内存态）。 */
  function saveState() {
    if (!stateFile) return Promise.resolve(false)
    const payload = serializeState()
    stateWriteChain = stateWriteChain.then(async () => {
      try {
        await mkdir(dirname(stateFile), { recursive: true })
        await writeFile(stateFile, payload, 'utf8')
        return true
      } catch {
        return false
      }
    })
    return stateWriteChain
  }

  function queueStateWrite() {
    if (stateFile) void saveState()
  }

  /** 从 state.json 重新载入（覆盖同 id 记录）；失败返回 false，不抛出。 */
  async function loadState() {
    if (!stateFile) return false
    try {
      return applyStatePayload(await readFile(stateFile, 'utf8'))
    } catch {
      return false
    }
  }

  /* ---- 对外方法 ---- */

  /**
   * 记录一次「确认后」的探针结论。
   * @param {string} providerId
   * @param {{ok:boolean, code?:string, layer?:'L1'|'L2'|'L3', detail?:string, latencyMs?:number}} result
   * @param {number} [at] 毫秒时间戳
   */
  function markProbe(providerId, result = {}, at = Date.now()) {
    const record = requireProvider(providerId)
    const testedAt = Number.isFinite(at) ? at : Date.now()
    const source = result && typeof result === 'object' ? result : {}
    const layerId = normalizeLayerId(source.layer)

    // M1：L3 结果整条忽略（面板固定 '—'），不推进检查时间、不参与判定
    if (layerId === 'L3') return describeProvider(record)

    const ok = asOk(source.ok)
    record.layers[layerId] = {
      ok,
      code: source.code ?? null,
      at: testedAt,
      detail: String(source.detail ?? ''),
    }
    record.lastCheckAt = testedAt
    if (ok === true) record.lastOkAt = testedAt

    const next = deriveStatus(record)
    if (next === 'healthy') record.lastError = null
    else if (ok === false) record.lastError = probeErrorText(source)

    // 观测日志：先记本次探针，再记（可能的）迁移，读起来是「检查 → 结论」
    appendEvent({
      providerId: record.id,
      event: 'probe',
      detail: probeDetailText(source),
      at: testedAt,
      layer: layerId,
      ok,
      code: source.code ?? null,
      latencyMs: Number.isFinite(source.latencyMs) ? source.latencyMs : null,
    })
    setStatus(record, next, probeDetailText(source), testedAt)
    queueStateWrite()
    return describeProvider(record)
  }

  /**
   * M3-a：L3 回读结论。状态规则（在 L1/L2 判定之上，绝不覆盖 L1/L2 的 down）：
   * - cognee：连续 miss≥2 ⇒ down（lastError 注明「L3 连续未检索到」）；单次 miss ⇒ degraded；
   *   streak 只对 code==='miss' 计数——server/auth/unreachable/timeout 等服务故障类失败
   *   当次 degraded 但 streak 不动（服务故障是 L1/L2 判定域，不混入写入丢失语义）；
   * - tdai：任何 miss ⇒ degraded；
   * - confirmed ⇒（L1/L2 均 healthy 时）healthy，发 degraded→healthy 迁移事件；
   * - no-session / unsupported（ok:'—'）：照常记录层，不计 streak、不改变状态。
   * streak 内部计数，confirmed / no-session 清零；不持久化（重启后重新累计）。
   */
  function markL3(providerId, result = {}, at = Date.now()) {
    const record = requireProvider(providerId)
    const testedAt = Number.isFinite(at) ? at : Date.now()
    const source = result && typeof result === 'object' ? result : {}
    const code = source.code ?? null

    // '—' 结果（no-session / unsupported）：记录层但不计 streak、不参与状态判定
    if (code === 'no-session' || code === 'unsupported') {
      record.layers.L3 = { ok: UNKNOWN_OK, code, at: testedAt, detail: String(source.detail ?? '') }
      record.lastCheckAt = testedAt
      l3Streaks.set(record.id, 0)
      appendEvent({
        providerId: record.id,
        event: 'l3',
        detail: probeDetailText(source),
        at: testedAt,
        layer: 'L3',
        ok: UNKNOWN_OK,
        code,
        latencyMs: Number.isFinite(source.latencyMs) ? source.latencyMs : null,
      })
      queueStateWrite()
      return describeProvider(record)
    }

    const ok = asOk(source.ok)
    record.layers.L3 = { ok, code, at: testedAt, detail: String(source.detail ?? '') }
    record.lastCheckAt = testedAt
    if (ok === true) record.lastOkAt = testedAt

    appendEvent({
      providerId: record.id,
      event: 'l3',
      detail: probeDetailText(source),
      at: testedAt,
      layer: 'L3',
      ok,
      code,
      latencyMs: Number.isFinite(source.latencyMs) ? source.latencyMs : null,
    })

    const l1l2Status = deriveStatus(record) // 只看 L1/L2
    if (ok === true) {
      l3Streaks.set(record.id, 0)
      // confirmed ⇒（L1/L2 均 healthy 时）healthy；L1/L2 down 时不覆盖。
      if (l1l2Status === 'healthy' && record.status !== 'healthy') {
        record.lastError = null
        setStatus(record, 'healthy', probeDetailText(source), testedAt)
      }
    } else if (l1l2Status !== 'down') {
      // streak 只数 miss（写入丢失信号）；server/auth/unreachable/timeout 等其它失败
      // 是服务故障（L1/L2 判定域），当次 degraded 但 streak 不动。
      const isMiss = code === 'miss'
      const streak = isMiss ? (l3Streaks.get(record.id) ?? 0) + 1 : (l3Streaks.get(record.id) ?? 0)
      if (isMiss) l3Streaks.set(record.id, streak)
      if (isMiss && record.id !== 'tdai' && streak >= 2) {
        record.lastError = `L3 连续未检索到（${streak} 次）: ${probeErrorText(source)}`
        setStatus(record, 'down', record.lastError, testedAt)
      } else if (isMiss) {
        record.lastError = `L3 未检索到: ${probeErrorText(source)}`
        setStatus(record, 'degraded', record.lastError, testedAt)
      } else {
        // 服务故障类失败：当次 degraded，保留原始错误，streak 不动。
        record.lastError = `L3 回读失败: ${probeErrorText(source)}`
        setStatus(record, 'degraded', record.lastError, testedAt)
      }
    }
    queueStateWrite()
    return describeProvider(record)
  }

  /**
   * M2/M3 预留：置 degraded + 原因。M1 无自动触发点，下一次 markProbe 会以 L1/L2 结论覆盖。
   */
  function markDegraded(providerId, reason) {
    const record = requireProvider(providerId)
    const text = String(reason ?? '')
    if (text) record.lastError = text
    setStatus(record, 'degraded', text, Date.now())
    queueStateWrite()
    return describeProvider(record)
  }

  /** 订阅状态迁移事件；返回取消订阅函数（可重复调用）。 */
  function onTransition(fn) {
    if (typeof fn !== 'function') throw new TypeError('onTransition(fn) 需要函数')
    listeners.add(fn)
    return () => {
      listeners.delete(fn)
    }
  }

  /** 轻量状态：{ providers: { [id]: {...} }, aggregate }，全部为副本。 */
  function getStatus() {
    const snapshotProviders = {}
    for (const [id, record] of providers) snapshotProviders[id] = describeProvider(record)
    return { providers: snapshotProviders, aggregate: aggregateStatus(snapshotProviders) }
  }

  /** getStatus() 全量 + events（近 maxEvents 条，最新在前，供日志流直接渲染）。 */
  function snapshot() {
    return { ...getStatus(), events: events.slice().reverse() }
  }

  /* ---- 构造期恢复（重启后徽标与日志可恢复） ---- */
  if (stateFile) {
    try {
      applyStatePayload(readFileSync(stateFile, 'utf8'))
    } catch {
      // 首次启动 / 文件不可读：内存态起步
    }
  }
  if (eventsFile) {
    try {
      events = parseJsonl(readFileSync(eventsFile, 'utf8')).slice(-maxEvents)
    } catch {
      // 首次启动 / 文件不可读：空日志起步
    }
  }

  return {
    markProbe,
    markL3,
    markDegraded,
    onTransition,
    getStatus,
    snapshot,
    appendEvent,
    readEvents,
    loadState,
    saveState,
  }
}

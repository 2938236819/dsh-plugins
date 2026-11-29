/**
 * memory-hub 探针调度器（Task 4）。
 *
 * 职责：
 * - 按 hubConfig.providers[id].tier 注册 light/medium 心跳 interval（off 不注册），
 *   分钟数取 TIER_INTERVALS_MIN。
 * - probeNow(id, {tier})：deep = light → medium 顺序跑；light/medium 只跑对应单项。
 *   任何一项失败 ⇒ timers.setTimeout(recheckDelayMs) 后只复测失败的那一项：
 *   复测仍失败 ⇒ state.markProbe(失败)（此时才可能触发 down 迁移事件）；
 *   复测成功 ⇒ state.markProbe(成功)（若此前未确认失败则无事件）。
 *   —— 只把「确认后」的结果传给 state；单次失败且复测成功时也 markProbe 成功
 *   （at 用首轮探针时间，即探针延迟记进 lastCheckAt），但不产生失败事件。
 * - maybeSessionProbe(now)：T1 首轮深检；距上次深检 < sessionProbeThrottleMs 则跳过
 *   （多会话去重）；深检集合 = hubConfig 中 enabled 的全部 provider。
 * - 契约（Task 3）：state.markProbe 内部已 appendEvent('probe') 并只在状态迁移时
 *   触发 onTransition —— 调度器绝不自己再 appendEvent 记 probe 行，也不发 toast。
 * - timers 注入 { setTimeout, clearTimeout, setInterval, clearInterval, Date.now }，
 *   默认取全局；stop() 清全部未决定时器；start() 幂等。
 * - 复测防抖：同一 provider 同层同时只允许一个在途复测（定时器未触发或复测进行中，
 *   再次失败不叠加 setTimeout）。
 */

/** 频率档 → 心跳间隔（分钟）。 */
export const TIER_INTERVALS_MIN = {
  off: null,
  eco: { light: 30, medium: 60 },
  standard: { light: 10, medium: 30 },
  frequent: { light: 5, medium: 15 },
}

const DEFAULT_TIMERS = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
  Date,
}

function minutesToMs(minutes) {
  return minutes * 60_000
}

/**
 * 创建探针调度器。
 * @param {object} opts
 * @param {Array<{id:string, probeLight:Function, probeMedium:Function}>} opts.adapters
 *   Task 2 适配器实例列表（按 id 索引）。
 * @param {object} opts.state Task 3 状态机（createHealthState 返回值）。
 * @param {object} opts.hubConfig 形如 { providers: { [id]: { enabled, tier } } }。
 * @param {object} [opts.timers] 可注入定时器（测试用手动桩）。
 * @param {number} [opts.recheckDelayMs=30000] 失败复测延迟。
 * @param {number} [opts.sessionProbeThrottleMs=1800000] 会话首轮深检节流窗口。
 */
export function createScheduler({
  adapters,
  state,
  hubConfig,
  timers,
  recheckDelayMs = 30_000,
  sessionProbeThrottleMs = 1_800_000,
}) {
  if (!adapters || typeof adapters !== 'object') throw new TypeError('adapters 必须提供')
  if (!state || typeof state.markProbe !== 'function') throw new TypeError('state 必须提供（createHealthState）')
  if (!hubConfig || typeof hubConfig !== 'object') throw new TypeError('hubConfig 必须提供')

  const t = { ...DEFAULT_TIMERS, ...(timers && typeof timers === 'object' ? timers : {}) }
  const now = () => t.Date.now()

  /** adapters 列表或 { [id]: adapter } 两种形态都支持，统一为 Map。 */
  const adapterMap = new Map()
  const adapterList = Array.isArray(adapters) ? adapters : Object.values(adapters)
  for (const adapter of adapterList) {
    if (adapter && adapter.id) adapterMap.set(String(adapter.id), adapter)
  }

  const providerConfigs = () => {
    const source = hubConfig.providers && typeof hubConfig.providers === 'object' ? hubConfig.providers : {}
    const out = {}
    for (const [id, raw] of Object.entries(source)) {
      const cfg = raw && typeof raw === 'object' ? raw : {}
      out[String(id)] = { enabled: cfg.enabled !== false, tier: String(cfg.tier ?? 'off') }
    }
    return out
  }

  /* ---- 运行时状态 ---- */
  let started = false
  /**
   * 代际 token：每次 stop() 递增。stop 之前注册的复测回调落地时若代际不符，
   * 丢弃结论（不写 state、不注册新定时器），防止幽灵复测污染重建后的新状态。
   */
  let generation = 0
  /** @type {object[]} 已注册的 interval 句柄 */
  let intervals = []
  /**
   * 在途复测登记：key = `${providerId}:${layer}`。
   * timer 存在（未触发）或 inFlight 期间，同 key 的失败不再叠加 setTimeout。
   * @type {Map<string, {timer: object|null, inFlight: boolean, at: number}>}
   */
  const pendingRechecks = new Map()

  /* ---- 单项探针 ---- */

  async function runProbe(adapter, layerId, tier) {
    const fn = layerId === 'L2' ? adapter.probeMedium : adapter.probeLight
    if (typeof fn !== 'function') return result(true, 'ok', layerId)
    const res = await fn.call(adapter)
    const source = res && typeof res === 'object' ? res : {}
    return {
      ok: source.ok === true,
      code: source.code ?? null,
      layer: source.layer ?? layerId,
      detail: String(source.detail ?? ''),
      latencyMs: Number.isFinite(source.latencyMs) ? source.latencyMs : null,
      _tier: tier,
    }
  }

  function result(ok, code, layer, detail = '') {
    return { ok, code, layer, detail, latencyMs: null }
  }

  /**
   * 确认后的结论写回 state。at 用首轮探针时间（把探针延迟记进 lastCheckAt）。
   * 只在这里调 markProbe（其内部自动记 probe 行 + 迁移事件），调度器不再 appendEvent。
   */
  function confirm(providerId, probedResult, at) {
    return state.markProbe(providerId, probedResult, at)
  }

  /**
   * 失败 ⇒ 注册复测；复测落地 ⇒ confirm。同 key 防抖。
   * 注册与回调各处均以代际 token 校验——stop（代际递增）后落地的结论一律丢弃。
   */
  function scheduleRecheck(providerId, layerId, failure, failedAt, recheckTier, probeGen) {
    if (probeGen !== generation) return // 该失败来自上一代（stop 前）的在途探针：不得注册复测
    const key = `${providerId}:${layerId}`
    const existing = pendingRechecks.get(key)
    if (existing && (existing.timer || existing.inFlight)) return // 防抖：不叠加
    const gen = generation // 注册时代际快照
    const entry = { timer: null, inFlight: false, at: failedAt, tier: recheckTier }
    pendingRechecks.set(key, entry)
    entry.timer = t.setTimeout(async () => {
      entry.timer = null
      if (gen !== generation) return // stop 后落地：幽灵复测，直接丢弃
      entry.inFlight = true
      try {
        const adapter = adapterMap.get(providerId)
        if (!adapter) return
        const rechecked = await runProbe(adapter, layerId, entry.tier)
        if (gen !== generation) return // 复测在途期间发生 stop：结论作废
        confirm(providerId, rechecked, entry.at)
      } catch {
        // 复测异常视为失败结论，绝不抛出污染定时器链
        if (gen !== generation) return
        confirm(providerId, { ...failure }, entry.at)
      } finally {
        entry.inFlight = false
        if (!entry.timer) pendingRechecks.delete(key)
      }
    }, recheckDelayMs)
  }

  /**
   * 跑指定档位探针；失败项进入复测确认流程。
   * @returns {Promise<void>}
   */
  async function probeTier(providerId, tier) {
    const adapter = adapterMap.get(providerId)
    if (!adapter) return
    const layers = tier === 'deep' ? ['L1', 'L2'] : tier === 'light' ? ['L1'] : tier === 'medium' ? ['L2'] : []
    const at = now()
    const gen = generation // 本次探针运行的代际快照（手动 probeNow 在 stop 后调用仍有效）
    for (const layerId of layers) {
      let probed
      try {
        probed = await runProbe(adapter, layerId, tier)
      } catch {
        probed = result(false, 'unreachable', layerId, 'probe threw')
      }
      if (probed.ok) {
        if (gen === generation) confirm(providerId, probed, at)
      } else {
        scheduleRecheck(providerId, layerId, probed, at, tier, gen)
      }
    }
  }

  /* ---- 对外方法 ---- */

  /**
   * 立即探针。tier='deep' ⇒ light → medium 顺序；'light'/'medium' ⇒ 单项。
   * 失败项一律走 setTimeout(recheckDelayMs) 复测确认。
   */
  async function probeNow(providerId, { tier = 'deep' } = {}) {
    const id = String(providerId ?? '')
    if (!id || !adapterMap.has(id)) return
    await probeTier(id, tier === 'medium' || tier === 'light' ? tier : 'deep')
  }

  /** 按 tier 注册 light/medium 心跳 interval；幂等。 */
  function start() {
    if (started) return
    started = true
    for (const [id, cfg] of Object.entries(providerConfigs())) {
      if (!cfg.enabled) continue
      const minutes = TIER_INTERVALS_MIN[cfg.tier]
      if (!minutes) continue
      for (const layerId of ['L1', 'L2']) {
        const tier = layerId === 'L1' ? 'light' : 'medium'
        const ms = minutesToMs(minutes[tier])
        const handle = t.setInterval(() => {
          void probeTier(id, tier).catch(() => {})
        }, ms)
        intervals.push(handle)
      }
    }
  }

  /** 清全部未决定时器（interval + 在途复测 timeout）。可重复调用；递增代际使在途回调结论作废。 */
  function stop() {
    started = false
    generation += 1
    for (const handle of intervals) t.clearInterval(handle)
    intervals = []
    for (const entry of pendingRechecks.values()) {
      if (entry.timer) {
        t.clearTimeout(entry.timer)
        entry.timer = null
      }
    }
    pendingRechecks.clear()
  }

  /**
   * 会话首轮深检（T1）：距上次深检 < sessionProbeThrottleMs 则跳过；
   * 执行集合 = hubConfig 中 enabled 的全部 provider（各跑 deep）。
   * @param {number} [nowMs] 毫秒时间戳，默认 timers.Date.now()
   */
  async function maybeSessionProbe(nowMs = now()) {
    const at = Number.isFinite(nowMs) ? nowMs : now()
    if (at - lastSessionProbe < sessionProbeThrottleMs && lastSessionProbe !== -Infinity) return false
    lastSessionProbe = at
    const enabled = Object.entries(providerConfigs())
      .filter(([, cfg]) => cfg.enabled)
      .map(([id]) => id)
    await Promise.all(enabled.map((id) => probeTier(id, 'deep')))
    return true
  }
  let lastSessionProbe = -Infinity

  return { start, stop, probeNow, maybeSessionProbe }
}

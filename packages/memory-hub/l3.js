/**
 * memory-hub L3 写入回读引擎（M3-a，「真实生效」可见化的核心件）。
 *
 * L1/L2 证明「服务活着」，L3 证明「你真正写入的那条记忆能被检索回来」：
 * hub 在 turn/end 记录本轮用户消息指纹（collapse 空白 + 小写 + 截前 24 字符），
 * 按 provider 延迟（cognee 120s / tdai 180s）后调各自只读检索接口回读，
 * 命中 = 确认写入真实生效。零 LLM：cognee 走 CHUNKS 向量检索（本地 embedding），
 * tdai 走 memory-bridge conversation/search（BM25+向量）。
 *
 * 契约：
 * - recordTurn / dispose 全路径 try/catch，绝不向调用方抛出；
 * - 定时器全走注入 timers（默认全局 setTimeout，且 unref 不阻止进程退出），dispose 清全部 pending；
 * - 同一 provider 新指纹覆盖旧 pending（旧定时器作废）；
 * - verify 异常归 markL3(ok:false, code:'server')；
 * - adapter 无 verifyLastWrite（旧版适配器）→ 记 ok:'—' code:'unsupported'，不挂定时器。
 */

/** 共用归一化助手：折叠空白 + 小写（cognee/tdai 适配器与指纹引擎共用同一份）。 */
export function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 最短可用指纹长度：短于此的文本区分度不足，返回空串让调用方跳过。 */
const MIN_FINGERPRINT_LENGTH = 8
/** 指纹截取长度。 */
const FINGERPRINT_LENGTH = 24

/**
 * 纯函数：collapse 空白 + 小写 + 截前 24 字符；结果 <8 字符返回 ''（调用方跳过）。
 */
export function fingerprintOf(text) {
  const normalized = normalizeText(text)
  if (normalized.length < MIN_FINGERPRINT_LENGTH) return ''
  return normalized.slice(0, FINGERPRINT_LENGTH)
}

/** 默认延迟（毫秒）：按 provider 写入到可检索的典型收敛时间。 */
export const DEFAULT_L3_DELAYS = { cognee: 120_000, tdai: 180_000 }

/**
 * miss 重试延迟（毫秒，spec §6.2 校准）：tdai 的 BM25 索引对刚写入内容有构建滞后
 * （实测写入 ~180s 未命中、数分钟后可命中）→ tdai 首验 miss 后 90s 自动重试一次；
 * cognee 单次验证已可靠命中，不配置即不重试。
 */
export const DEFAULT_L3_MISS_RETRY_DELAYS = { tdai: 90_000 }

/** 默认定时器：全局 setTimeout/clearTimeout，且 unref（不阻止宿主进程退出）。 */
const DEFAULT_TIMERS = {
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms)
    if (typeof timer?.unref === 'function') timer.unref()
    return timer
  },
  clearTimeout: (t) => clearTimeout(t),
}

/**
 * 创建 L3 回读引擎。
 * @param {object} opts
 * @param {object} opts.state 健康状态机（markL3 由它实现）。
 * @param {object} opts.adapters {[id]: adapter}（l3 直接按 id 取用）。
 * @param {object} [opts.timers] 注入 { setTimeout, clearTimeout }（测试用手动桩）。
 * @param {object} [opts.delays] {[id]: ms}，默认 { cognee: 120000, tdai: 180000 }。
 * @param {object} [opts.missRetryDelays] {[id]: ms} 首验 miss 后的一次性重试延迟，
 *   默认 { tdai: 90000 }（BM25 索引滞后校准）；未配置的 provider 不重试。
 * @param {() => string[]} opts.enabledProviders 由宿主提供的启用 provider id 清单（读 hubConfig 活引用）。
 * @returns {{ recordTurn(text: string, sessionId?: string, at?: number): void, dispose(): void }}
 */
export function createL3Tracker({
  state,
  adapters,
  timers,
  delays = DEFAULT_L3_DELAYS,
  missRetryDelays = DEFAULT_L3_MISS_RETRY_DELAYS,
  enabledProviders,
}) {
  const timerDeps = timers && typeof timers.setTimeout === 'function' ? timers : DEFAULT_TIMERS
  /** {[id]: { fingerprint, timer }} pending 回读任务。 */
  const pending = new Map()
  /** {[id]: timer} 首验 miss 后的一次性重试定时器（新指纹到达即取消）。 */
  const retries = new Map()
  let disposed = false

  function cancelRetry(providerId) {
    const timer = retries.get(providerId)
    if (timer) {
      timerDeps.clearTimeout(timer)
      retries.delete(providerId)
    }
  }

  /** 首验 miss（且 provider 配置了重试、且非重试本身）⇒ 排一次性重试。 */
  function scheduleRetry(providerId, fingerprint, sessionId) {
    const delayMs = missRetryDelays?.[providerId]
    if (!(Number.isFinite(delayMs) && delayMs > 0)) return
    cancelRetry(providerId)
    const timer = timerDeps.setTimeout(() => {
      retries.delete(providerId)
      void (async () => {
        try {
          await verify(providerId, fingerprint, sessionId, true)
        } catch {
          // 与首验同款：state 打炸也不得外抛
        }
      })()
    }, delayMs)
    retries.set(providerId, timer)
  }

  /** 延迟到期后执行一次回读，并把结论交给 state.markL3。sessionId 透传给适配器。 */
  async function verify(providerId, fingerprint, sessionId, isRetry = false) {
    let result
    try {
      result = await adapters?.[providerId]?.verifyLastWrite(fingerprint, sessionId)
    } catch (error) {
      result = { ok: false, code: 'server', layer: 'L3', detail: error instanceof Error ? error.message : String(error) }
    }
    state.markL3(providerId, result ?? { ok: false, code: 'server', detail: 'L3 校验无结果', layer: 'L3' })
    if (!isRetry && result?.code === 'miss') scheduleRetry(providerId, fingerprint, sessionId)
  }

  /** 单个 provider 的 pending 安排（含全部防御，绝不抛出）。 */
  function schedule(providerId, fingerprint, sessionId) {
    const delayMs = Number.isFinite(delays?.[providerId]) && delays[providerId] > 0
      ? delays[providerId]
      : DEFAULT_L3_DELAYS.tdai
    const adapter = adapters?.[providerId]
    if (!adapter || typeof adapter.verifyLastWrite !== 'function') {
      // 旧版适配器没有 L3 能力：记 '—' 占位结果，不挂定时器。
      state.markL3?.(providerId, {
        ok: '—',
        code: 'unsupported',
        layer: 'L3',
        detail: '此 provider 暂不支持 L3 回读',
      })
      return
    }
    const existing = pending.get(providerId)
    if (existing) {
      timerDeps.clearTimeout(existing.timer)
      pending.delete(providerId)
    }
    // 新指纹到达 ⇒ 取消该 provider 在途的 miss 重试（走新一轮完整流程）。
    cancelRetry(providerId)
    const timer = timerDeps.setTimeout(() => {
      pending.delete(providerId)
      void (async () => {
        try {
          await verify(providerId, fingerprint, sessionId)
        } catch (error) {
          try {
            state.markL3?.(providerId, {
              ok: false,
              code: 'server',
              layer: 'L3',
              detail: error instanceof Error ? error.message : String(error),
            })
          } catch {
            // state 打炸也不得外抛
          }
        }
      })()
    }, delayMs)
    pending.set(providerId, { fingerprint, sessionId, timer })
  }

  /**
   * 记录本轮用户消息：对每个启用 provider 安排延迟回读。
   * sessionId（产生指纹的那个会话）随 pending 存储并在到期时透传给适配器
   * （spec §6.2 修订：tdai 回读限定本会话，杜绝跨会话身份污染）。
   * 指纹过短（<8 字符）直接忽略。整体不抛出。
   */
  function recordTurn(text, sessionId, _at = Date.now()) {
    if (disposed) return
    try {
      const fingerprint = fingerprintOf(text)
      if (!fingerprint) return
      const ids = typeof enabledProviders === 'function' ? enabledProviders() : []
      for (const providerId of Array.isArray(ids) ? ids : []) {
        try {
          schedule(providerId, fingerprint, typeof sessionId === 'string' && sessionId.trim() ? sessionId : undefined)
        } catch {
          // 单个 provider 安排失败不影响其它 provider
        }
      }
    } catch {
      // 绝不向主链路抛出
    }
  }

  /** 清全部 pending 定时器；幂等。 */
  function dispose() {
    disposed = true
    for (const entry of pending.values()) {
      try {
        timerDeps.clearTimeout(entry.timer)
      } catch {
        // 清理失败忽略
      }
    }
    pending.clear()
    for (const timer of retries.values()) {
      try {
        timerDeps.clearTimeout(timer)
      } catch {
        // 清理失败忽略
      }
    }
    retries.clear()
  }

  return { recordTurn, dispose }
}

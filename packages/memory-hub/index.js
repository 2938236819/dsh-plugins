/**
 * @wfm-cn/dsh-memory-hub —— 宿主半部（M1 观测版，Task 5 宿主接线）。
 *
 * 串联 Task 2/3/4 的三个模块：
 *   - adapters.js：cognee / tdai 只读探针（cognee 连接参数每次探针前重读文件，支持 key 轮换）；
 *   - state.js：健康状态机（显式传 DEFAULT_STATE_FILE / DEFAULT_EVENTS_FILE，
 *     具备重启恢复与观测日志落盘；markProbe 内部自动记 probe 行，宿主不再 appendEvent）；
 *   - scheduler.js：hub 级单例调度器（apply 只创建一次，配置热更新时对同一实例
 *     stop → 换 hubConfig/adapters → start，跨会话节流去重依赖单例）。
 *
 * 接线面：
 *   - 配置三层合并：bundle config（apply 的 config 参数）< ~/.dsh/memory-hub/config.json
 *     （设置页落盘）→ normalizeHubConfig 归一化；
 *   - 路由（webServer prefix /memory-hub）：/status、/status/detail、/check、/config（GET/POST）；
 *   - 工具 memory_health_report：把分层健康状态以纯文本交给模型；
 *   - 钩子 session/event：turn/start ⇒ maybeSessionProbe()，整体 try/catch，绝不阻塞对话。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  createCogneeAdapter,
  createTdaiAdapter,
  readCogneeConnection,
  DEFAULT_COGNEE_SETTINGS_FILE,
  DEFAULT_COGNEE_CREDENTIAL_FILE,
  DEFAULT_TDAI_BASE_URL,
  DEFAULT_TDAI_SERVICE_ID,
  PROBE_CONVERSATION_ID,
} from './adapters.js'
import {
  createHealthState,
  DEFAULT_STATE_DIR,
  DEFAULT_STATE_FILE,
  DEFAULT_EVENTS_FILE,
} from './state.js'
import { createScheduler, TIER_INTERVALS_MIN } from './scheduler.js'
import { createL3Tracker } from './l3.js'

export const name = 'memory-hub'
export const inject = ['tools', 'webServer']

/**
 * 当前活跃会话 id（session/event 钩子记录，任意事件类型都刷新）。
 * tdai L2 探针经 getter 实时读取——模块级变量，热更新/retarget 不会把旧值固化进闭包。
 */
let activeSessionId = null

/**
 * 最近一次 system-prompt/assemble 捕获的会话 id（L3 回读身份回退源）。
 * 真机 session/event 第一参的 session 对象上取不到 id（恒为空），mock 形状掩盖了这一点；
 * cognee-memory 实证 context.agent.session 是活的 Session 实例（id 为 "session-<uuid>"，
 * 正是 tdai proxy 认的格式）。每个会话每轮 assemble 都刷新——多会话时 = 最近活跃会话，
 * 与 L3「产生指纹的那个会话」语义一致（指纹与身份来自同一轮）。
 */
let lastTurnSessionId = null

const TIERS = Object.keys(TIER_INTERVALS_MIN)

/** 已知记忆连接器 id（工具 enum 与 /check 校验共用同一份清单）。 */
const PROVIDER_IDS = ['cognee', 'tdai']

/** 工具输出统一按纯文本回给模型。 */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
}

/* ================= 配置归一化 ================= */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function firstNonEmptyString(value, fallback) {
  if (typeof value === 'string' && value.trim()) return value.trim()
  return fallback
}

/**
 * 凭据掩码（只用于 HTTP 下发）：前 4 … 后 4。
 * 过短的 key（≤8）收窄成 首1…尾1，避免首尾重叠后把整串拼回来——不下发明文的兜底。
 */
function maskSecret(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  if (text.length <= 8) return `${text.slice(0, 1)}…${text.slice(-1)}`
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

/**
 * hubConfig 归一化：非法值一律回默认。
 * shape: { providers: { cognee: {enabled,tier},
 *                       tdai: {enabled,tier,baseUrl,serviceId,conversationId,apiKey} } }
 * tdai.apiKey：可选鉴权 key（默认 ''，空 = 不发鉴权头）。落盘在 config.json（用户本地文件），
 * 但绝不通过 HTTP 下发明文——GET /config 只给 apiKeyHint 掩码。
 */
export function normalizeHubConfig(input) {
  const src = isPlainObject(input) ? input : {}
  const providers = isPlainObject(src.providers) ? src.providers : {}
  const cognee = isPlainObject(providers.cognee) ? providers.cognee : {}
  const tdai = isPlainObject(providers.tdai) ? providers.tdai : {}
  return {
    providers: {
      cognee: {
        enabled: typeof cognee.enabled === 'boolean' ? cognee.enabled : true,
        tier: TIERS.includes(cognee.tier) ? cognee.tier : 'standard',
      },
      tdai: {
        enabled: typeof tdai.enabled === 'boolean' ? tdai.enabled : true,
        tier: TIERS.includes(tdai.tier) ? tdai.tier : 'standard',
        baseUrl: firstNonEmptyString(tdai.baseUrl, DEFAULT_TDAI_BASE_URL),
        serviceId: firstNonEmptyString(tdai.serviceId, DEFAULT_TDAI_SERVICE_ID),
        // 探针用会话 id；无活跃会话 id 时用这个（M1 不做会话追踪）。
        conversationId: firstNonEmptyString(tdai.conversationId, PROBE_CONVERSATION_ID),
        // 可选鉴权 key：空串 = 不发鉴权头（tdai proxy 目前不强制，前瞻字段）。
        apiKey: firstNonEmptyString(tdai.apiKey, ''),
      },
    },
  }
}

/** 深合并（patch 覆盖 base；仅普通对象递归）。 */
function deepMerge(base, patch) {
  const out = { ...base }
  for (const [key, value] of Object.entries(isPlainObject(patch) ? patch : {})) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value)
    else out[key] = value
  }
  return out
}

async function readJsonFileSafe(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 同步版（apply 时读小配置文件，避免异步加载与 POST /config 写盘竞态）。 */
function readJsonFileSafeSync(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 路径解析抽成可注入参数（测试注入临时目录）。 */
function resolvePaths(options = {}) {
  const opts = isPlainObject(options) ? options : {}
  return {
    stateFile: typeof opts.stateFile === 'string' && opts.stateFile ? opts.stateFile : DEFAULT_STATE_FILE,
    eventsFile: typeof opts.eventsFile === 'string' && opts.eventsFile ? opts.eventsFile : DEFAULT_EVENTS_FILE,
    configFile:
      typeof opts.configFile === 'string' && opts.configFile ? opts.configFile : join(DEFAULT_STATE_DIR, 'config.json'),
  }
}

export function apply(ctx, config = {}, options = {}) {
  const log = (level, ...args) => ctx.logger?.[level]?.(...args)
  const paths = resolvePaths(options)
  const readConnection =
    typeof options?.readConnection === 'function' ? options.readConnection : readCogneeConnection
  // cognee 连接文件写路径（与 readCogneeConnection 默认读路径同源），测试可注入临时目录。
  const cogneeSettingsFile =
    typeof options?.cogneeSettingsFile === 'string' && options.cogneeSettingsFile
      ? options.cogneeSettingsFile
      : DEFAULT_COGNEE_SETTINGS_FILE
  const cogneeCredentialFile =
    typeof options?.cogneeCredentialFile === 'string' && options.cogneeCredentialFile
      ? options.cogneeCredentialFile
      : DEFAULT_COGNEE_CREDENTIAL_FILE
  const makeScheduler =
    typeof options?.schedulerFactory === 'function'
      ? options.schedulerFactory
      : (deps) => createScheduler({ ...deps, recheckDelayMs: options?.recheckDelayMs })

  /* ---- 状态机：显式传文件路径，具备重启恢复与观测日志（纯内存态是留给测试的降级形态） ---- */
  const state = createHealthState({
    stateFile: paths.stateFile,
    eventsFile: paths.eventsFile,
  })

  state.onTransition((transition) => {
    log(
      'info',
      'memory-hub: %s 状态迁移 %s → %s（%s）',
      transition.providerId,
      transition.from,
      transition.to,
      transition.detail || '-',
    )
  })

  /* ---- 适配器：cognee 每次探针前重读连接文件（key 可能被 Cognee 设置页轮换）；tdai 可换配置 ---- */

  function createCogneeFreshAdapter() {
    return {
      id: 'cognee',
      async probeLight() {
        return createCogneeAdapter(await readConnection()).probeLight()
      },
      async probeMedium() {
        return createCogneeAdapter(await readConnection()).probeMedium()
      },
      async verifyLastWrite(fingerprint) {
        return createCogneeAdapter(await readConnection()).verifyLastWrite(fingerprint)
      },
    }
  }

  function createTdaiProxyAdapter() {
    const conversationIdGetter = () => activeSessionId
    let target = createTdaiAdapter({
      conversationId: conversationIdGetter, // 占位，由 retarget 立即覆盖
      serviceId: undefined,
      baseUrl: undefined,
    })
    function retarget(tdaiConfig) {
      target = createTdaiAdapter({
        baseUrl: tdaiConfig.baseUrl,
        serviceId: tdaiConfig.serviceId,
        apiKey: tdaiConfig.apiKey,
        // getter 每次探针实时读模块级 activeSessionId，retarget 重建也不会固化旧值。
        conversationId: conversationIdGetter,
      })
    }
    return {
      id: 'tdai',
      probeLight: () => target.probeLight(),
      probeMedium: () => target.probeMedium(),
      // sessionId 必须透传（l3.js 调用是 verifyLastWrite(fingerprint, sessionId)）：
      // 漏传会让 tdai L3 回读收到 undefined → no-session 短路 → L3 永远 '—'（test/l3-seam.test.mjs 钉死）。
      verifyLastWrite: (fingerprint, sessionId) => target.verifyLastWrite(fingerprint, sessionId),
      retarget,
    }
  }

  /* ---- hubConfig：bundle config 为默认层，设置页落盘 config.json 覆盖 ---- */

  const hubConfig = normalizeHubConfig(config)
  const cogneeAdapter = createCogneeFreshAdapter()
  const tdaiAdapter = createTdaiProxyAdapter()
  const adapters = { cognee: cogneeAdapter, tdai: tdaiAdapter }

  // 落盘覆盖层：apply 时同步读一次（文件很小，且避免与随后的 POST /config 写盘竞态）。
  const storedConfig = readJsonFileSafeSync(paths.configFile)
  if (Object.keys(storedConfig).length > 0) {
    hubConfig.providers = normalizeHubConfig(deepMerge(config, storedConfig)).providers
    log('info', 'memory-hub: 已加载配置文件 %s', paths.configFile)
  }
  // retarget 必须在 stored 覆盖层合并之后：tdai 探针地址以最终 hubConfig 为准。
  tdaiAdapter.retarget(hubConfig.providers.tdai)

  /* ---- 调度器：hub 级单例；热更新 = 同一实例 stop → 换配置 → start ---- */

  let scheduler = null

  function ensureScheduler() {
    if (!scheduler) {
      scheduler = makeScheduler({ adapters, state, hubConfig })
    }
    return scheduler
  }

  /** 把归一化后的 hubConfig 热应用到现有单例（scheduler 读 hubConfig 是活引用）。 */
  function hotApply(nextHub) {
    hubConfig.providers = nextHub.providers
    tdaiAdapter.retarget(hubConfig.providers.tdai)
    const instance = ensureScheduler()
    instance.stop()
    instance.start()
  }

  ensureScheduler().start()
  // cordis 语义：effect(fn) 立即执行 fn，其返回值（函数）才是卸载时的清理回调。
  ctx.effect(() => () => ensureScheduler().stop())

  /* ---- L3 回读引擎：turn/end 指纹 → 延迟校验（dispose 挂 effect） ---- */

  const makeL3Tracker =
    typeof options?.l3Factory === 'function' ? options.l3Factory : (deps) => createL3Tracker(deps)
  const l3Tracker = makeL3Tracker({
    state,
    adapters,
    // enabledProviders 读 hubConfig 活引用：面板禁用 provider 后新轮次即不再回读。
    enabledProviders: enabledProviderIds,
  })
  ctx.effect(() => () => l3Tracker.dispose())

  /* ---- 探针 / 启用集合 ---- */

  function enabledProviderIds() {
    return Object.entries(hubConfig.providers)
      .filter(([, cfg]) => cfg && cfg.enabled !== false)
      .map(([id]) => id)
  }

  async function probeNow(providerId, opts) {
    return ensureScheduler().probeNow(providerId, opts)
  }

  /* ---- 钩子：turn/start ⇒ 会话首轮深检；user 消息累积 + turn/end ⇒ L3 回读 ---- */

  /** per-session 本轮 user 消息累积（WeakMap：会话对象 → string[]；不跨包 import）。 */
  const turnBuffers = new WeakMap()

  /** 本地 extractText：从 DSH 消息对象尽量稳定取文本（与 cognee-memory 同款，不引包）。 */
  function extractText(message) {
    if (!message) return ''
    const content = message.content ?? message.message?.content ?? message.data?.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === 'string' ? part : part?.text ?? part?.content ?? ''))
        .filter(Boolean)
        .join('\n')
    }
    if (typeof message.text === 'string') return message.text
    if (typeof message.data?.text === 'string') return message.data.text
    return ''
  }

  /** 本轮 user 消息累积 + turn/end 触发 L3 回读。整体 try/catch，绝不抛出。 */
  function accumulateAndMaybeRecord(session, event) {
    const type = event?.type
    if (!session || typeof session !== 'object') return
    if (type === 'turn/start') {
      turnBuffers.set(session, [])
      return
    }
    if (type === 'user/message') {
      const payload = event.data?.message ?? event.data
      if (payload?.source?.kind && payload.source.kind !== 'user') return
      const text = extractText(payload).trim()
      if (!text) return
      const buffer = turnBuffers.get(session)
      if (Array.isArray(buffer)) buffer.push(text)
      return
    }
    if (type !== 'turn/end') return
    const buffer = turnBuffers.get(session)
    turnBuffers.set(session, [])
    if (event.data?.reason?.kind !== 'completed') return
    const text = Array.isArray(buffer) ? buffer.join('\n').trim() : ''
    if (!text) return
    // spec §6.2 修订：回读限定在产生指纹的那个会话——并行会话的 turn 事件
    // 会覆盖「最后活跃会话」，跨会话身份会让 tdai proxy 报 session not initialized。
    // 真机 session/event 第一参取不到 id → 回退 system-prompt/assemble 捕获值。
    const turnSessionId = session?.id ?? session?.sessionId ?? lastTurnSessionId
    try {
      l3Tracker.recordTurn(text, typeof turnSessionId === 'string' ? turnSessionId : undefined)
    } catch {
      // L3 任何异常不得抛入主链路
    }
  }

  /* ---- system-prompt/assemble：捕获最近活跃会话 id（L3 回读身份回退源，waterfall 语义） ---- */

  ctx.on('system-prompt/assemble', async (_input, context, next) => {
    // 只读捕获，绝不阻塞系统提示组装：整体 try/catch 且必须调用并返回 next()（参照 cognee-memory 写法）。
    try {
      const sid = context?.agent?.session?.id ?? context?.agent?.session?.sessionId
      if (sid) lastTurnSessionId = String(sid)
    } catch {
      // 捕获失败静默——组装照常
    }
    return await next()
  })

  ctx.on('session/event', (session, event) => {
    try {
      // 任意事件类型都刷新活跃会话 id（tdai L2/L3 探针身份来源），容错包裹已有。
      const sessionId = session?.id ?? session?.sessionId
      if (sessionId) activeSessionId = String(sessionId)

      // 临时诊断（真机定位用）：turn/end 拿到的 session.id 为空时，打一行会话对象的键名，
      // 看清真实形状后再改属性路径，随后移除本段。独立 try/catch——诊断本身绝不影响对话。
      // 临时诊断：定位后移除本日志与 test/index-hooks.test.mjs 中「诊断临时日志」两条用例（互相引用，防假锚）。
      if (event?.type === 'turn/end' && !sessionId) {
        try {
          log('warn', 'memory-hub: turn/end 缺会话 id（诊断临时日志）session keys=%j', Object.keys(session ?? {}).slice(0, 20))
        } catch { /* 诊断失败静默 */ }
      }

      accumulateAndMaybeRecord(session, event)

      if (event?.type !== 'turn/start') return
      void (async () => {
        try {
          await ensureScheduler().maybeSessionProbe()
        } catch {
          // 探针失败不影响对话
        }
      })()
    } catch (error) {
      log('warn', 'memory-hub: 会话钩子异常：%s', error instanceof Error ? error.message : String(error))
    }
  })

  /* ---- 工具 ---- */

  ctx.inject(['tools'], (toolCtx) => {
    const tools = toolCtx.get('tools')
    if (!tools || typeof tools.register !== 'function') {
      log('warn', 'memory-hub: tools 服务不可用，工具未注册')
      return
    }

    function formatTime(at) {
      if (!at) return '从未'
      try {
        return new Date(at).toLocaleString('zh-CN', { hour12: false })
      } catch {
        return String(at)
      }
    }

    function layerLine(layer, label) {
      if (!layer || layer.ok === null || layer.ok === undefined) return `${label}: 未探测`
      const code = layer.code ?? '-'
      return `${label}: ${layer.ok ? '通过' : '失败'}（${code}${layer.latencyMs != null ? `，${layer.latencyMs}ms` : ''}）`
    }

    function formatProvider(id, info) {
      const lines = [`【${id}】状态: ${info.status}；最近检查: ${formatTime(info.lastCheckAt)}；最近正常: ${formatTime(info.lastOkAt)}`]
      lines.push(`  ${layerLine(info.layers?.L1, 'L1 轻探')} / ${layerLine(info.layers?.L2, 'L2 中探')}`)
      if (info.layers?.L2?.code === 'no-session' || info.layers?.L1?.code === 'no-session') {
        lines.push('  暂无活跃会话身份，打开任一会话后自动恢复')
      }
      if (info.lastError) lines.push(`  最近错误: ${info.lastError}`)
      return lines.join('\n')
    }

    toolCtx.effect(() =>
      tools.register({
        name: 'memory_health_report',
        description: '查询记忆连接器健康状态：各记忆服务是否正常、最近检查/写入时间、待处理问题。',
        parameters: {
          type: 'object',
          properties: {
            provider: { type: 'string', enum: PROVIDER_IDS },
            refresh: { type: 'boolean', description: '先立即深检再返回' },
          },
          additionalProperties: false,
        },
        output: TEXT_OUTPUT,
        timeoutMs: 120000,
        async execute(args) {
          try {
            const ids = enabledProviderIds()
            if (ids.length === 0) {
              return '当前没有任何启用的记忆连接器（cognee / tdai 均未启用）。可在 memory-hub 面板（/memory-hub）开启探活。'
            }
            let targets = ids
            const wanted = typeof args?.provider === 'string' ? args.provider.trim() : ''
            if (wanted) {
              if (!hubConfig.providers[wanted]?.enabled) {
                return `记忆连接器 ${wanted} 未启用，无法报告其健康状态。`
              }
              targets = [wanted]
            }
            if (args?.refresh === true) {
              for (const id of targets) {
                try {
                  await probeNow(id, { tier: 'deep' })
                } catch {
                  // 单个 provider 深检失败不影响报告生成
                }
              }
            }
            const status = state.getStatus()
            const lines = [`记忆连接器健康状态（聚合: ${status.aggregate}）`]
            for (const id of targets) {
              const info = status.providers[id]
              lines.push(info ? formatProvider(id, info) : `【${id}】尚未探测（等待首次心跳）`)
            }
            lines.push(`探测频率档: cognee=${hubConfig.providers.cognee?.tier ?? '-'}, tdai=${hubConfig.providers.tdai?.tier ?? '-'}`)
            return lines.join('\n')
          } catch (error) {
            return `查询记忆健康状态失败：${error instanceof Error ? error.message : String(error)}`
          }
        },
      }),
    )

    log('info', 'memory-hub: 已注册工具 memory_health_report')
  })

  /* ---- 路由 ---- */

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer')
    if (!webServer || typeof webServer.register !== 'function') {
      log('warn', 'memory-hub: webServer 服务不可用，面板路由未注册')
      return
    }

    const ROUTE = '/memory-hub'

    async function readJsonBody(req, limit = 64 * 1024) {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > limit) throw new Error('请求体过大')
        chunks.push(chunk)
      }
      if (chunks.length === 0) return {}
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    }

    function sendJson(res, status, payload) {
      const body = JSON.stringify(payload)
      res.statusCode = status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(body)
    }

    /**
     * hub 段的安全视图（GET/POST /config 共用）：tdai.apiKey 绝不下发明文，
     * 换成 apiKeyHint 掩码；其余字段（enabled/tier/baseUrl/serviceId）照旧。
     */
    function publicHubConfig() {
      const { apiKey, ...rest } = hubConfig.providers.tdai ?? {}
      return {
        providers: {
          ...hubConfig.providers,
          tdai: { ...rest, apiKeyHint: maskSecret(apiKey) },
        },
      }
    }

    async function configPayload() {
      const conn = await readConnection().catch(() => ({ baseUrl: '', datasetName: '', apiKey: '' }))
      const key = typeof conn.apiKey === 'string' ? conn.apiKey : ''
      return {
        hub: publicHubConfig(),
        cognee: {
          baseUrl: conn.baseUrl,
          datasetName: conn.datasetName,
          // 只发掩码，绝不下发明文 key。
          apiKeyHint: key ? `${key.slice(0, 6)}…${key.slice(-4)}` : '',
          // M2-b：cognee-memory 侧已支持热重载，面板三字段可编辑。
          editable: true,
        },
      }
    }

    /**
     * cognee 连接段写入：读 cognee-memory.json（坏 JSON 视为 {}）→
     * 仅深合并 baseUrl / datasetName 两键（其余未知键原样保留）→ 写回；
     * apiKey 非空时另写凭据文件。单用户场景，同步读改写即可，先读后写不留整文件覆盖路径。
     */
    async function writeCogneeConnection(patch) {
      if (!isPlainObject(patch)) return
      const stored = await readJsonFileSafe(cogneeSettingsFile)
      const next = { ...stored }
      if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) next.baseUrl = patch.baseUrl.trim()
      if (typeof patch.datasetName === 'string' && patch.datasetName.trim()) next.datasetName = patch.datasetName.trim()
      await mkdir(dirname(cogneeSettingsFile), { recursive: true })
      await writeFile(cogneeSettingsFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      const apiKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : ''
      if (apiKey) {
        await mkdir(dirname(cogneeCredentialFile), { recursive: true })
        await writeFile(cogneeCredentialFile, apiKey, 'utf8')
        log('info', 'memory-hub: cognee API Key 已更新 %s', cogneeCredentialFile)
      }
      log('info', 'memory-hub: cognee 连接配置已写入 %s（cognee-memory 将热重载）', cogneeSettingsFile)
    }

    async function writeConfigFile(nextHub) {
      await mkdir(dirname(paths.configFile), { recursive: true })
      await writeFile(paths.configFile, `${JSON.stringify(nextHub, null, 2)}\n`, 'utf8')
    }

    webCtx.effect(() =>
      webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: async (req, res) => {
          const path = (req.url ?? '/').split('?')[0].slice(ROUTE.length) || '/'
          const method = req.method ?? 'GET'
          try {
            if (method === 'GET' && path === '/status') {
              sendJson(res, 200, state.getStatus())
              return
            }
            if (method === 'GET' && path === '/status/detail') {
              sendJson(res, 200, state.snapshot())
              return
            }
            if (method === 'POST' && path === '/check') {
              const body = await readJsonBody(req)
              const wanted = typeof body?.provider === 'string' ? body.provider.trim() : ''
              // 未知 id 直接 400：过滤后剩下的空集合静默 no-op 会让调用方误以为体检生效。
              if (wanted && !PROVIDER_IDS.includes(wanted)) {
                sendJson(res, 400, { error: 'unknown provider' })
                return
              }
              const targets = wanted ? [wanted] : enabledProviderIds()
              for (const id of targets) {
                try {
                  await probeNow(id, { tier: 'deep' })
                } catch {
                  // 单个 provider 失败继续下一个
                }
              }
              sendJson(res, 200, state.getStatus())
              return
            }
            if (method === 'GET' && path === '/config') {
              sendJson(res, 200, await configPayload())
              return
            }
            if (method === 'POST' && path === '/config') {
              const body = await readJsonBody(req)
              // cognee 连接段（baseUrl/datasetName/apiKey）走独立写路径，不进 hub 归一化。
              if (isPlainObject(body?.cognee)) {
                await writeCogneeConnection(body.cognee)
              }
              const incoming = isPlainObject(body?.hub) ? body.hub : body
              const nextHub = normalizeHubConfig(deepMerge(hubConfig, incoming))
              await writeConfigFile(nextHub)
              hotApply(nextHub)
              log('info', 'memory-hub: 配置已更新并热生效')
              sendJson(res, 200, { ok: true, hub: publicHubConfig() })
              return
            }
            sendJson(res, 404, { error: `unknown route: ${method} ${path}` })
          } catch (error) {
            sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
    )
  })
}

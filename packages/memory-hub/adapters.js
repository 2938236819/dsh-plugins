/**
 * memory-hub 适配器层：cognee / tdai 的 L1+L2 探针纯函数（Task 2）。
 *
 * 判定表（plan §Task 2，逐行实现，勿加表外行为）：
 * - cognee probeLight：GET {baseUrl}/health → 2xx=ok；拒连/DNS=unreachable；abort=timeout；
 *   401/403=auth；其它=server。
 * - cognee probeMedium：POST {baseUrl}/api/v1/search
 *   body {query:'memory-hub ping', searchType:'CHUNKS', datasets:[datasetName], onlyContext:true, topK:1}
 *   头 x-api-key → 200=ok；404 且 detail 含 NoDataError / No searchable memory = ok(code no-data)；
 *   401=清凭据缓存重读文件重试一次，仍 401=auth；其余同上分类。
 * - tdai probeLight：GET {baseUrl}/health（proxy 免身份端点）→ 2xx=ok；拒连=unreachable；abort=timeout；其它=server。
 * - tdai probeMedium：POST {baseUrl}/memory-bridge/v3/atomic/search
 *   头 x-tdai-service-id + x-conversation-id（取 conversationId getter，无活跃会话身份 ⇒
 *   no-session，不发请求），body {query:'cognee', limit:1}
 *   → 信封 code===0=ok；code!==0=server(detail=message)；拒连=unreachable；abort=timeout。
 * - readCogneeConnection：settingsFile JSON.parse 抛错 → 回 {}（用默认值），不抛出；
 *   apiKey 顺序 opts.apiKey > env > 凭据文件。
 */
import { readFile } from 'node:fs/promises'
import { normalizeText } from './l3.js'
import { homedir } from 'node:os'
import { join } from 'node:path'

// L3 共用归一化助手（collapse 空白 + 小写）与指纹引擎同源。

/** 探针超时（毫秒）：轻 / 中。 */
export const PROBE_TIMEOUTS = { light: 3000, medium: 10000 }

export const DEFAULT_COGNEE_BASE_URL = 'http://localhost:8000'
export const DEFAULT_COGNEE_DATASET = 'dsh'
export const DEFAULT_COGNEE_SETTINGS_FILE = join(homedir(), '.dsh', 'cognee-memory.json')
export const DEFAULT_COGNEE_CREDENTIAL_FILE = join(homedir(), '.dsh', 'cognee-api-key')
export const DEFAULT_TDAI_BASE_URL = 'http://localhost:8096'
export const DEFAULT_TDAI_SERVICE_ID = 'default'
export const PROBE_CONVERSATION_ID = 'memory-hub-probe'

/* ================= 基础工具 ================= */

function trimTrailingSlash(url) {
  return String(url || '').replace(/\/+$/, '')
}

/** 统一 fetch：AbortController 超时受控。abort 抛 AbortError，由调用方分类。 */
async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** 把任何探测异常映射为 ProbeResult 的一部分（code: unreachable | timeout | server）。 */
function classifyFailure(error) {
  if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return 'timeout'
  return 'unreachable'
}

/** 组装一个 ProbeResult。 */
function probeResult(code, layer, detail, startedAt) {
  return {
    ok: code === 'ok' || code === 'no-data' || code === 'confirmed',
    code,
    layer,
    detail: String(detail ?? ''),
    latencyMs: Date.now() - startedAt,
  }
}

async function readTextFileSafe(path) {
  try {
    return (await readFile(path, 'utf8')).trim()
  } catch {
    return ''
  }
}

/* ================= cognee 连接参数 ================= */

/**
 * 读取 cognee 连接参数 → { baseUrl, datasetName, apiKey }。
 * settingsFile（~/.dsh/cognee-memory.json）JSON.parse 抛错 → 按 {} 处理，用默认值，绝不抛出。
 * apiKey 优先级：opts.apiKey > 环境变量（opts.apiKeyEnv，默认 COGNEE_API_KEY）> 凭据文件。
 */
export async function readCogneeConnection(opts = {}) {
  const settingsFile = opts.settingsFile || DEFAULT_COGNEE_SETTINGS_FILE
  let settings = {}
  try {
    const raw = await readFile(settingsFile, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') settings = parsed
  } catch {
    settings = {}
  }
  const baseUrl = trimTrailingSlash(opts.baseUrl || settings.baseUrl || DEFAULT_COGNEE_BASE_URL)
  const datasetName = String(opts.datasetName || settings.datasetName || DEFAULT_COGNEE_DATASET).trim() ||
    DEFAULT_COGNEE_DATASET

  let apiKey = ''
  if (opts.apiKey && String(opts.apiKey).trim()) {
    apiKey = String(opts.apiKey).trim()
  } else {
    const envName = opts.apiKeyEnv || 'COGNEE_API_KEY'
    const fromEnv = process.env[envName]
    if (fromEnv && fromEnv.trim()) {
      apiKey = fromEnv.trim()
    } else {
      apiKey = await readTextFileSafe(opts.credentialFile || DEFAULT_COGNEE_CREDENTIAL_FILE)
    }
  }
  return { baseUrl, datasetName, apiKey }
}

/* ================= cognee 适配器 ================= */

/**
 * 创建 cognee 适配器 → { id:'cognee', probeLight, probeMedium }。
 * opts（均可选）：baseUrl / datasetName / apiKey / apiKeyEnv / settingsFile / credentialFile /
 * lightTimeoutMs / mediumTimeoutMs（测试用覆盖，默认取 PROBE_TIMEOUTS）。
 */
export function createCogneeAdapter(opts = {}) {
  const lightTimeoutMs = opts.lightTimeoutMs ?? PROBE_TIMEOUTS.light
  const mediumTimeoutMs = opts.mediumTimeoutMs ?? PROBE_TIMEOUTS.medium

  // 凭据缓存：probeMedium 401 时清掉，强制重读凭据文件重试一次。
  let cachedConnection = null

  async function getConnection() {
    if (!cachedConnection) cachedConnection = await readCogneeConnection(opts)
    return cachedConnection
  }

  /** L1：GET {baseUrl}/health。 */
  async function probeLight() {
    const startedAt = Date.now()
    const conn = await getConnection()
    let res
    try {
      res = await fetchWithTimeout(`${conn.baseUrl}/health`, { method: 'GET' }, lightTimeoutMs)
    } catch (error) {
      return probeResult(classifyFailure(error), 'L1', error?.message ?? String(error), startedAt)
    }
    if (res.status === 401 || res.status === 403) {
      return probeResult('auth', 'L1', `health ${res.status}`, startedAt)
    }
    if (res.ok) return probeResult('ok', 'L1', `health ${res.status}`, startedAt)
    return probeResult('server', 'L1', `health ${res.status}`, startedAt)
  }

  /** 单次 search 请求。 */
  function searchOnce(baseUrl, datasetName, apiKey) {
    return fetchWithTimeout(
      `${baseUrl}/api/v1/search`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({
          query: 'memory-hub ping',
          searchType: 'CHUNKS',
          datasets: [datasetName],
          onlyContext: true,
          topK: 1,
        }),
      },
      mediumTimeoutMs,
    )
  }

  /** L2：POST {baseUrl}/api/v1/search。401 时清凭据缓存重读文件重试一次。 */
  async function probeMedium() {
    const startedAt = Date.now()
    const conn = await getConnection()

    let res
    try {
      res = await searchOnce(conn.baseUrl, conn.datasetName, conn.apiKey)
    } catch (error) {
      return probeResult(classifyFailure(error), 'L2', error?.message ?? String(error), startedAt)
    }

    if (res.status === 401) {
      // 凭据轮换：清缓存、强制重读凭据文件，重试恰好一次。
      cachedConnection = null
      const fresh = {
        ...conn,
        apiKey: await readTextFileSafe(opts.credentialFile || DEFAULT_COGNEE_CREDENTIAL_FILE),
      }
      try {
        const retry = await searchOnce(fresh.baseUrl, fresh.datasetName, fresh.apiKey)
        res = retry
        cachedConnection = fresh
      } catch (error) {
        return probeResult(classifyFailure(error), 'L2', error?.message ?? String(error), startedAt)
      }
    }

    let detail = ''
    try {
      detail = (await res.text()).slice(0, 300)
    } catch {
      detail = ''
    }

    if (res.status === 401) return probeResult('auth', 'L2', detail || 'search 401', startedAt)
    if (res.ok) return probeResult('ok', 'L2', `search ${res.status}`, startedAt)
    if (res.status === 404 && (detail.includes('NoDataError') || detail.includes('No searchable memory'))) {
      return probeResult('no-data', 'L2', detail.slice(0, 120), startedAt)
    }
    return probeResult('server', 'L2', detail || `search ${res.status}`, startedAt)
  }

  /** L3 回读：单次 search 请求（query=指纹，topK=3）。 */
  function verifySearchOnce(baseUrl, datasetName, apiKey, fingerprint) {
    return fetchWithTimeout(
      `${baseUrl}/api/v1/search`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
        body: JSON.stringify({
          query: fingerprint,
          searchType: 'CHUNKS',
          datasets: [datasetName],
          onlyContext: true,
          topK: 3,
        }),
      },
      mediumTimeoutMs,
    )
  }

  /**
   * L3：回读校验——真正写入的那条指纹能否被检索回来。
   * 200 任一片段 normalize 后 includes(fingerprint) ⇒ confirmed；
   * 200 无命中 / 404 NoDataError（空库查无此物）⇒ miss；
   * 401 走既有重读凭据重试一次逻辑；超时/拒网按既有分类。
   */
  async function verifyLastWrite(fingerprint) {
    const startedAt = Date.now()
    const fp = normalizeText(fingerprint)
    if (!fp) return probeResult('miss', 'L3', '空指纹，跳过校验', startedAt)
    const conn = await getConnection()

    let res
    try {
      res = await verifySearchOnce(conn.baseUrl, conn.datasetName, conn.apiKey, fp)
    } catch (error) {
      return probeResult(classifyFailure(error), 'L3', error?.message ?? String(error), startedAt)
    }

    if (res.status === 401) {
      // 凭据轮换：与 probeMedium 同款——清缓存、重读凭据文件、重试恰好一次。
      cachedConnection = null
      const fresh = {
        ...conn,
        apiKey: await readTextFileSafe(opts.credentialFile || DEFAULT_COGNEE_CREDENTIAL_FILE),
      }
      try {
        res = await verifySearchOnce(fresh.baseUrl, fresh.datasetName, fresh.apiKey, fp)
        cachedConnection = fresh
      } catch (error) {
        return probeResult(classifyFailure(error), 'L3', error?.message ?? String(error), startedAt)
      }
    }

    let bodyText = ''
    try {
      bodyText = await res.text()
    } catch {
      bodyText = ''
    }
    const detail = bodyText.slice(0, 300)

    if (res.status === 401) return probeResult('auth', 'L3', detail || 'search 401', startedAt)
    if (res.ok) {
      let fragments = []
      try {
        const parsed = JSON.parse(bodyText)
        if (Array.isArray(parsed)) fragments = parsed
      } catch {
        fragments = []
      }
      const hit = fragments.some((fragment) => {
        const text = typeof fragment === 'string' ? fragment : fragment?.text ?? fragment?.content ?? ''
        return normalizeText(text).includes(fp) || normalizeText(JSON.stringify(fragment ?? '')).includes(fp)
      })
      return hit
        ? probeResult('confirmed', 'L3', `命中片段（返回 ${fragments.length} 条）`, startedAt)
        : probeResult('miss', 'L3', '检索成功但未命中指纹', startedAt)
    }
    if (res.status === 404 && (detail.includes('NoDataError') || detail.includes('No searchable memory'))) {
      // 空库查无此物：语义是「没搜到」不是服务故障。
      return probeResult('miss', 'L3', detail.slice(0, 120), startedAt)
    }
    return probeResult('server', 'L3', detail || `search ${res.status}`, startedAt)
  }

  return { id: 'cognee', probeLight, probeMedium, verifyLastWrite }
}

/* ================= tdai 适配器 ================= */

/**
 * 创建 tdai 适配器 → { id:'tdai', probeLight, probeMedium }。
 * opts（均可选）：baseUrl（默认 http://localhost:8096，绝不写容器 IP）/
 * serviceId（默认 default）/ conversationId（string 或 getter `() => string|null`；
 * string 向后兼容，getter 返回空/null 表示暂无活跃会话身份）/
 * apiKey（可选；非空时所有请求带 `Authorization: Bearer <key>`。tdai proxy 目前不强制鉴权，
 * 此字段是前瞻能力；头格式按 Bearer 约定，若 proxy 实际鉴权方案不同需调整这里）/
 * lightTimeoutMs / mediumTimeoutMs。
 *
 * 判定（Ruling：spec §6.2 固定探针 id 策略作废）：
 * - L1：GET {baseUrl}/health（proxy 免身份端点）。2xx=ok；拒连=unreachable；超时=timeout；其它=server。
 * - L2：POST search，先取会话身份：无 ⇒ no-session（不发请求）；有 ⇒ x-conversation-id 发请求，信封判定不变。
 */
export function createTdaiAdapter(opts = {}) {
  const baseUrl = trimTrailingSlash(opts.baseUrl || DEFAULT_TDAI_BASE_URL)
  const serviceId = opts.serviceId || DEFAULT_TDAI_SERVICE_ID
  /** 鉴权头：apiKey 非空才带（空 = 现状行为：不发任何鉴权头）。 */
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : ''
  const authHeaders = apiKey ? { authorization: `Bearer ${apiKey}` } : null
  const conversationIdSpec =
    opts.conversationId === undefined ? PROBE_CONVERSATION_ID : opts.conversationId
  /** string 兼容 + getter；空值归一为 null（= 暂无活跃会话身份）。 */
  function currentConversationId() {
    const value = typeof conversationIdSpec === 'function' ? conversationIdSpec() : conversationIdSpec
    const text = typeof value === 'string' ? value.trim() : ''
    return text || null
  }
  const lightTimeoutMs = opts.lightTimeoutMs ?? PROBE_TIMEOUTS.light
  const mediumTimeoutMs = opts.mediumTimeoutMs ?? PROBE_TIMEOUTS.medium

  /** L1：GET {baseUrl}/health——免身份端点，服务存活与「无会话身份」从此可区分。 */
  async function probeLight() {
    const startedAt = Date.now()
    let res
    try {
      res = await fetchWithTimeout(
        `${baseUrl}/health`,
        authHeaders ? { method: 'GET', headers: authHeaders } : { method: 'GET' },
        lightTimeoutMs,
      )
    } catch (error) {
      return probeResult(classifyFailure(error), 'L1', error?.message ?? String(error), startedAt)
    }
    if (res.ok) return probeResult('ok', 'L1', `health ${res.status}`, startedAt)
    return probeResult('server', 'L1', `health ${res.status}`, startedAt)
  }

  /** 单次 search 请求（调用方保证 conversationId 非空）。 */
  function searchOnce(conversationId, timeoutMs) {
    return fetchWithTimeout(
      `${baseUrl}/memory-bridge/v3/atomic/search`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-tdai-service-id': serviceId,
          'x-conversation-id': conversationId,
          ...(authHeaders ?? {}),
        },
        body: JSON.stringify({ query: 'cognee', limit: 1 }),
      },
      timeoutMs,
    )
  }

  async function probeMedium() {
    const startedAt = Date.now()

    // 先取活跃会话身份；取不到时不发请求（发了也只会被 proxy 以 401 拒绝）。
    const conversationId = currentConversationId()
    if (!conversationId) {
      return probeResult(
        'no-session',
        'L2',
        '暂无活跃会话身份，打开任一会话后自动恢复',
        startedAt,
      )
    }

    let res
    try {
      res = await searchOnce(conversationId, mediumTimeoutMs)
    } catch (error) {
      return probeResult(classifyFailure(error), 'L2', error?.message ?? String(error), startedAt)
    }

    let envelope = null
    try {
      envelope = JSON.parse(await res.text())
    } catch {
      envelope = null
    }
    if (!envelope || typeof envelope.code !== 'number') {
      return probeResult('server', 'L2', `http ${res.status}，信封无效`, startedAt)
    }
    if (envelope.code === 0) return probeResult('ok', 'L2', envelope.message ?? 'code=0', startedAt)
    return probeResult('server', 'L2', envelope.message ?? `code=${envelope.code}`, startedAt)
  }

  /**
   * L3：回读校验——本轮写入的指纹能否从会话记忆检索回来。
   * 会话身份是显式参数（spec §6.2 修订：取产生指纹的那个会话，杜绝跨会话污染）：
   * 缺失/空白 ⇒ no-session 短路（不发请求）；getter/conversationIdSpec 只服务 probeMedium。
   * 信封 code===0：data.messages[] 防御提取（content 字段或整个元素 JSON 序列化后
   * includes 指纹，保守双查）任一命中 ⇒ confirmed；成功检索但没搜到 ⇒ miss；
   * code!==0：detail 含 'session not initialized' ⇒ no-session；其它是 proxy 侧错误 ⇒ server。
   */
  async function verifyLastWrite(fingerprint, conversationId) {
    const startedAt = Date.now()
    const fp = normalizeText(fingerprint)
    if (!fp) return probeResult('miss', 'L3', '空指纹，跳过校验', startedAt)

    const requestedConversationId =
      typeof conversationId === 'string' ? conversationId.trim() : ''
    if (!requestedConversationId) {
      return probeResult(
        'no-session',
        'L3',
        '暂无活跃会话身份，打开任一会话后自动恢复',
        startedAt,
      )
    }

    let res
    try {
      res = await fetchWithTimeout(
        `${baseUrl}/memory-bridge/v3/conversation/search`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tdai-service-id': serviceId,
            'x-conversation-id': requestedConversationId,
            ...(authHeaders ?? {}),
          },
          body: JSON.stringify({ query: fp, limit: 3 }),
        },
        mediumTimeoutMs,
      )
    } catch (error) {
      return probeResult(classifyFailure(error), 'L3', error?.message ?? String(error), startedAt)
    }

    let envelope = null
    try {
      envelope = JSON.parse(await res.text())
    } catch {
      envelope = null
    }
    if (!envelope || typeof envelope.code !== 'number') {
      return probeResult('server', 'L3', `http ${res.status}，信封无效`, startedAt)
    }
    if (envelope.code !== 0) {
      const message = String(envelope.message ?? `code=${envelope.code}`)
      if (message.includes('session not initialized')) {
        return probeResult('no-session', 'L3', message, startedAt)
      }
      // proxy 侧错误（非匹配失败）归 server，不算 miss。
      return probeResult('server', 'L3', message, startedAt)
    }

    // 防御提取 messages：data.messages 优先，data 本身是数组也可。
    const data = envelope.data
    const messages = Array.isArray(data?.messages)
      ? data.messages
      : Array.isArray(data)
        ? data
        : []
    const hit = messages.some((message) => {
      if (!message) return false
      if (typeof message.content === 'string' && normalizeText(message.content).includes(fp)) return true
      try {
        return normalizeText(JSON.stringify(message)).includes(fp)
      } catch {
        return false
      }
    })
    return hit
      ? probeResult('confirmed', 'L3', `命中消息（返回 ${messages.length} 条）`, startedAt)
      : probeResult('miss', 'L3', '检索成功但未命中指纹', startedAt)
  }

  return {
    id: 'tdai',
    probeLight,
    probeMedium,
    verifyLastWrite,
  }
}

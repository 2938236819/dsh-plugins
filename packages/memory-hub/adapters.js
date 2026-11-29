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
import { homedir } from 'node:os'
import { join } from 'node:path'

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
    ok: code === 'ok' || code === 'no-data',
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

  return { id: 'cognee', probeLight, probeMedium }
}

/* ================= tdai 适配器 ================= */

/**
 * 创建 tdai 适配器 → { id:'tdai', probeLight, probeMedium }。
 * opts（均可选）：baseUrl（默认 http://localhost:8096，绝不写容器 IP）/
 * serviceId（默认 default）/ conversationId（string 或 getter `() => string|null`；
 * string 向后兼容，getter 返回空/null 表示暂无活跃会话身份）/
 * lightTimeoutMs / mediumTimeoutMs。
 *
 * 判定（Ruling：spec §6.2 固定探针 id 策略作废）：
 * - L1：GET {baseUrl}/health（proxy 免身份端点）。2xx=ok；拒连=unreachable；超时=timeout；其它=server。
 * - L2：POST search，先取会话身份：无 ⇒ no-session（不发请求）；有 ⇒ x-conversation-id 发请求，信封判定不变。
 */
export function createTdaiAdapter(opts = {}) {
  const baseUrl = trimTrailingSlash(opts.baseUrl || DEFAULT_TDAI_BASE_URL)
  const serviceId = opts.serviceId || DEFAULT_TDAI_SERVICE_ID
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
      res = await fetchWithTimeout(`${baseUrl}/health`, { method: 'GET' }, lightTimeoutMs)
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

  return {
    id: 'tdai',
    probeLight,
    probeMedium,
  }
}

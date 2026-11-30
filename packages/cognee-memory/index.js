/**
 * @wfm-cn/dsh-cognee-memory
 *
 * 把本地 Cognee（知识图谱 + 向量记忆）接进 DSH：
 *
 *   1. 自动召回 —— `system-prompt/assemble` 钩子：每轮对话开始前，拿最后一条用户消息
 *      去 Cognee 检索，把命中的原文片段注入上下文（默认开，可关）。
 *   2. 自动捕获 —— `session/event` 钩子：每轮结束时把这一轮的用户/助手消息
 *      追加进 Cognee 的指定数据集（默认开，可关）。
 *   3. 三个工具 —— `cognee_search` / `cognee_remember` / `cognee_cognify`。
 *   4. 设置页 —— 客户端半部注册 `settings.section`，通过本文件的 HTTP 路由读写配置。
 *
 * 配置来源优先级：`~/.dsh/cognee-memory.json`（设置页写入） > bundle 配置（cordis.patch.yml）。
 *
 * 设计取舍：
 *   - 默认 `searchType: 'CHUNKS'`（纯向量，不调 LLM，实测 ~1.5s）。
 *   - 召回有超时（默认 3s），超时就放弃注入，绝不阻塞对话。
 *   - Cognee 的 `add` 只入库，**不 cognify 就搜不到**（404 NoDataError）。所以 add 之后
 *     按冷却时间在后台补一次 cognify；冷却默认 5 分钟，避免每轮都烧 LLM。
 *   - 鉴权用 Cognee 的 API Key（`X-Api-Key` 头）；Bearer 不接受。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { readFileSync, watch as fsWatch } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { createCogneeWriteQueue } from './cognee-queue.js'

export const name = 'cognee-memory'

/** 宿主需要这两个服务：tools 注册工具，webServer 给设置页开路由。 */
export const inject = ['tools', 'webServer']

const ROUTE = '/cognee-memory'
const SETTINGS_FILE = join(homedir(), '.dsh', 'cognee-memory.json')
const DEFAULT_CREDENTIAL_FILE = join(homedir(), '.dsh', 'cognee-api-key')
const DEFAULT_BASE_URL = 'http://localhost:8000'
const DEFAULT_DATASET = 'dsh'
const DEFAULT_QUEUE_FILE = join(homedir(), '.dsh', 'cognee-memory-queue', 'cognee.jsonl')

const DEFAULTS = {
  baseUrl: DEFAULT_BASE_URL,
  datasetName: DEFAULT_DATASET,
  autoRecall: true,
  autoCapture: true,
  autoCognify: true,
  captureRetry: true,
  topK: 3,
  maxChars: 400,
  timeoutMs: 3000,
  searchType: 'CHUNKS',
  cognifyCooldownMs: 300000,
  minCaptureChars: 40,
  maxCaptureChars: 4000,
}

const SEARCH_TYPES = ['CHUNKS', 'SUMMARIES', 'GRAPH_COMPLETION']

/** 工具输出统一按纯文本回给模型。 */
const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
}

function trimTrailingSlash(value) {
  return String(value).replace(/\/+$/, '')
}

function toPositiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === '1' || value === 1) return true
  if (value === 'false' || value === '0' || value === 0) return false
  return fallback
}

/** 把任意来源（bundle 配置 / 设置页 / 文件）收敛成一份合法配置。 */
export function normalizeSettings(input = {}) {
  const merged = { ...DEFAULTS, ...(input || {}) }
  const searchType = String(merged.searchType || DEFAULTS.searchType).toUpperCase()
  return {
    baseUrl: trimTrailingSlash(merged.baseUrl || DEFAULT_BASE_URL),
    datasetName: String(merged.datasetName || DEFAULT_DATASET).trim() || DEFAULT_DATASET,
    autoRecall: toBool(merged.autoRecall, DEFAULTS.autoRecall),
    autoCapture: toBool(merged.autoCapture, DEFAULTS.autoCapture),
    autoCognify: toBool(merged.autoCognify, DEFAULTS.autoCognify),
    captureRetry: toBool(merged.captureRetry, DEFAULTS.captureRetry),
    topK: Math.min(20, toPositiveInt(merged.topK, DEFAULTS.topK)),
    maxChars: Math.min(4000, toPositiveInt(merged.maxChars, DEFAULTS.maxChars)),
    timeoutMs: Math.min(60000, toPositiveInt(merged.timeoutMs, DEFAULTS.timeoutMs)),
    searchType: SEARCH_TYPES.includes(searchType) ? searchType : DEFAULTS.searchType,
    cognifyCooldownMs: toPositiveInt(merged.cognifyCooldownMs, DEFAULTS.cognifyCooldownMs),
    minCaptureChars: toPositiveInt(merged.minCaptureChars, DEFAULTS.minCaptureChars),
    maxCaptureChars: Math.min(20000, toPositiveInt(merged.maxCaptureChars, DEFAULTS.maxCaptureChars)),
  }
}

async function readSettingsFile(settingsFile = SETTINGS_FILE) {
  try {
    const raw = await readFile(settingsFile, 'utf8')
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

async function writeSettingsFile(settings, settingsFile = SETTINGS_FILE) {
  await mkdir(dirname(settingsFile), { recursive: true })
  await writeFile(settingsFile, JSON.stringify(settings, null, 2), 'utf8')
}

/** 从 DSH 消息对象里尽量稳定地取出文本。 */
export function extractText(message) {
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

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeoutMs))
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Cognee REST 客户端。单独导出以便脱离 DSH 运行时做端到端验证。
 */
export function createCogneeClient(options = {}) {
  const baseUrl = trimTrailingSlash(options.baseUrl || DEFAULT_BASE_URL)
  const datasetName = options.datasetName || DEFAULT_DATASET
  const searchType = options.searchType || 'CHUNKS'
  const topK = toPositiveInt(options.topK, 3)
  const recallTimeoutMs = toPositiveInt(options.timeoutMs, 3000)
  const writeTimeoutMs = toPositiveInt(options.writeTimeoutMs, 30000)
  const cognifyTimeoutMs = toPositiveInt(options.cognifyTimeoutMs, 600000)
  const maxChars = toPositiveInt(options.maxChars, 400)
  const autoCognify = options.autoCognify !== false
  const cognifyCooldownMs = toPositiveInt(options.cognifyCooldownMs, 300000)

  let cachedKey = options.apiKey ? String(options.apiKey).trim() : ''
  let lastCognifyAt = 0
  let cognifyInFlight = false

  async function resolveApiKey() {
    if (cachedKey) return cachedKey
    const fromEnv = process.env[options.apiKeyEnv || 'COGNEE_API_KEY']
    if (fromEnv && fromEnv.trim()) {
      cachedKey = fromEnv.trim()
      return cachedKey
    }
    try {
      const raw = await readFile(options.credentialFile || DEFAULT_CREDENTIAL_FILE, 'utf8')
      cachedKey = raw.trim()
    } catch {
      cachedKey = ''
    }
    return cachedKey
  }

  async function headers(extra = {}) {
    const key = await resolveApiKey()
    if (!key) {
      throw new Error(
        'cognee-memory: 缺少 API Key。请把 key 写入 ' +
          (options.credentialFile || DEFAULT_CREDENTIAL_FILE) +
          '，或在设置页填写。',
      )
    }
    return { 'x-api-key': key, ...extra }
  }

  /** 检索：返回命中的原文片段数组。未建图（404 NoDataError）视为空结果。 */
  async function search(query, limit = topK, timeoutMs = recallTimeoutMs) {
    const res = await fetchWithTimeout(
      `${baseUrl}/api/v1/search`,
      {
        method: 'POST',
        headers: await headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          query,
          searchType,
          datasets: [datasetName],
          onlyContext: true,
          topK: limit,
        }),
      },
      timeoutMs,
    )
    if (!res.ok) {
      if (res.status === 404) {
        const detail = await res.json().catch(() => ({}))
        const message = String(detail?.detail ?? '')
        if (message.includes('No searchable memory') || message.includes('NoDataError')) return []
        throw new Error(`Cognee search 失败: ${message || 'HTTP 404'}`)
      }
      if (res.status === 401 && cachedKey) {
        // key 可能已在 Cognee 侧轮换：清缓存重读凭据文件再试一次
        cachedKey = ''
        return search(query, limit, timeoutMs)
      }
      throw new Error(`Cognee search 失败: HTTP ${res.status}`)
    }
    const data = await res.json()
    const list = Array.isArray(data) ? data : []
    return list
      .map((item) => String(item?.search_result ?? '').trim())
      .filter((text) => text.length > 0)
  }

  /** 捕获：把一段对话文本追加到数据集（切片入库，不建图）。 */
  async function add(text) {
    const form = new FormData()
    form.set('datasetName', datasetName)
    form.set('raw_data', text)
    form.set('run_in_background', 'true')
    const res = await fetchWithTimeout(
      `${baseUrl}/api/v1/add`,
      { method: 'POST', headers: await headers(), body: form },
      writeTimeoutMs,
    )
    if (!res.ok) {
      if (res.status === 401 && cachedKey) {
        cachedKey = ''
        return add(text)
      }
      throw new Error(`Cognee add 失败: HTTP ${res.status}`)
    }

    maybeCognify()
    return res.json().catch(() => ({}))
  }

  /** 建图：对数据集跑 cognify（走 LLM，慢且贵）。 */
  async function cognify() {
    const res = await fetchWithTimeout(
      `${baseUrl}/api/v1/cognify`,
      {
        method: 'POST',
        headers: await headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ datasets: [datasetName] }),
      },
      cognifyTimeoutMs,
    )
    if (!res.ok) {
      if (res.status === 401 && cachedKey) {
        cachedKey = ''
        return cognify()
      }
      throw new Error(`Cognee cognify 失败: HTTP ${res.status}`)
    }
    return res.json().catch(() => ({}))
  }

  /** 按冷却时间在后台触发一次 cognify（不阻塞调用方、不并发重复跑）。 */
  function maybeCognify() {
    if (!autoCognify || cognifyInFlight) return
    if (Date.now() - lastCognifyAt < cognifyCooldownMs) return
    cognifyInFlight = true
    lastCognifyAt = Date.now()
    void cognify()
      .catch(() => {})
      .finally(() => {
        cognifyInFlight = false
      })
  }

  /** 把命中片段拼成注入块，总长不超过 maxChars。 */
  function formatRecall(snippets) {
    const seen = new Set()
    const lines = []
    let budget = maxChars
    for (const snippet of snippets) {
      const normalized = snippet.replace(/\s+/g, ' ').trim()
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      if (normalized.length + 2 > budget) {
        if (budget <= 20) break
        lines.push(`- ${normalized.slice(0, budget - 2)}…`)
        break
      }
      lines.push(`- ${normalized}`)
      budget -= normalized.length + 2
    }
    if (lines.length === 0) return ''
    return ['<cognee-memory source="cognee" dataset="' + datasetName + '">', ...lines, '</cognee-memory>'].join('\n')
  }

  return {
    search,
    add,
    cognify,
    formatRecall,
    baseUrl,
    datasetName,
    topK,
    maxChars,
    hasApiKey: Boolean(cachedKey),
    resolveApiKey,
    invalidateApiKey() {
      cachedKey = ''
    },
  }
}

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

export function apply(ctx, config = {}) {
  const log = (level, ...args) => ctx.logger?.[level]?.(...args)

  // 文件路径可注入（测试用）：默认仍是 ~/.dsh/ 下的固定路径。
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
  const settingsFile = str(config.settingsFile) || SETTINGS_FILE
  const credentialFile = str(config.credentialFile) || DEFAULT_CREDENTIAL_FILE
  const debounceMs = toPositiveInt(config.hotReloadDebounceMs, 300)
  const onSettingsApplied = typeof config.onSettingsApplied === 'function' ? config.onSettingsApplied : null

  // settings 是活对象：设置页保存后整体替换，钩子每次读取最新值。
  let settings = normalizeSettings(config)
  let client = createCogneeClient({ ...settings, credentialFile })
  if (onSettingsApplied) {
    try { onSettingsApplied(settings, client) } catch { /* 测试探针异常不影响主流程 */ }
  }

  // ── 写入必达队列（WAL + 退避补写）──────────────────────────────────────────
  // addFn 闭包读当前 client：设置页热更后自动用新 client。
  let queueLastError = null
  const queue = createCogneeWriteQueue({
    queueFile: typeof config.queueFile === 'string' && config.queueFile.trim() ? config.queueFile.trim() : DEFAULT_QUEUE_FILE,
    addFn: (text) => client.add(text),
    onAttempt: (info) => {
      if (info.ok) queueLastError = null
      else queueLastError = info.error ?? 'unknown'
    },
  })
  // cordis 语义：effect 回调立即执行，返回值（若是函数）作为卸载清理回调。
  ctx.effect(() => queue.dispose)

  // ── 配置热重载（M2-b）─────────────────────────────────────────────────────
  // 对 settings 文件与 apiKey 凭据文件挂 fs.watch（macOS/Linux 对单文件均可靠；
  // fs.watchFile 是 stat 轮询，延迟最低 1s 且更费 IO，故选 fs.watch）。
  // 触发后防抖 debounceMs 再处理；内容与上次读到的原始内容相同则 no-op——
  // 这同时消化了「设置页保存 → writeSettingsFile → watch 触发」的并发场景。
  let lastSettingsRaw = null
  let lastCredentialRaw = null
  const debounceTimers = new Set()
  const watchers = []

  function debounce(fn) {
    const timer = setTimeout(() => {
      debounceTimers.delete(timer)
      fn()
    }, debounceMs)
    debounceTimers.add(timer)
  }

  function reloadSettings() {
    let raw = null
    try {
      raw = readFileSync(settingsFile, 'utf8')
    } catch {
      return // 文件被删：保持现有配置，等它重新出现
    }
    if (raw === lastSettingsRaw) return
    lastSettingsRaw = raw
    let stored = {}
    try {
      stored = JSON.parse(raw)
    } catch {
      stored = {}
    }
    if (!stored || typeof stored !== 'object') stored = {}
    settings = normalizeSettings({ ...config, ...stored })
    client = createCogneeClient({ ...settings, credentialFile })
    log('info', 'cognee-memory: 检测到配置文件变更，已热重载 %s', settingsFile)
    if (onSettingsApplied) {
      try { onSettingsApplied(settings, client) } catch { /* 测试探针异常不影响主流程 */ }
    }
  }

  function reloadCredential() {
    let raw = null
    try {
      raw = readFileSync(credentialFile, 'utf8')
    } catch {
      return
    }
    if (raw === lastCredentialRaw) return
    lastCredentialRaw = raw
    // client 是活引用（重载/保存都会整体替换），清缓存让下次请求重读文件。
    client.invalidateApiKey()
    log('info', 'cognee-memory: 检测到 API Key 文件变更，已失效缓存 %s', credentialFile)
  }

  function watchFileHotReload(filePath, onChange) {
    const watchTarget = () => {
      try {
        const watcher = fsWatch(filePath, () => debounce(onChange))
        watchers.push(watcher)
        return true
      } catch (error) {
        // 目标文件尚不存在（ENOENT）：watch 其父目录，等它出现后再挂文件 watcher。
        // 其它错误（平台不支持等）：静默降级，绝不抛出阻断启动。
        if (error?.code !== 'ENOENT') {
          log('warn', 'cognee-memory: 热重载 watch 不可用（%s）：%s', filePath, error instanceof Error ? error.message : String(error))
          return true
        }
        try {
          const dirWatcher = fsWatch(dirname(filePath), (_event, filename) => {
            if (filename && filePath.endsWith(filename)) {
              try { dirWatcher.close() } catch { /* 已关闭则忽略 */ }
              if (watchTarget()) debounce(onChange) // 文件刚被创建，这本身就是一次变更
            }
          })
          watchers.push(dirWatcher)
          return true
        } catch (dirError) {
          log('warn', 'cognee-memory: 热重载 watch 不可用（%s）：%s', filePath, dirError instanceof Error ? dirError.message : String(dirError))
          return true
        }
      }
    }
    watchTarget()
  }

  watchFileHotReload(settingsFile, reloadSettings)
  watchFileHotReload(credentialFile, reloadCredential)

  // dispose：关 watcher + 清防抖 timer。
  ctx.effect(() => () => {
    for (const watcher of watchers) {
      try { watcher.close() } catch { /* 已关闭则忽略 */ }
    }
    for (const timer of debounceTimers) clearTimeout(timer)
    debounceTimers.clear()
  })

  // 启动时把落盘的覆盖项读进来（异步，不阻塞 apply）。注意与 watch 热重载的竞态：
  // apply 时刻读到的 stored 可能已经过期（.then 落地前文件已被外部改写/watch 已应用），
  // 因此 .then 里不直接用 stale stored 覆盖，而是复用 reloadSettings()：
  // 它同步重读文件现状并做 hash 比较——watch 已应用的相同内容直接 no-op，绝不回退。
  void readSettingsFile(settingsFile)
    .then((stored) => {
      if (!stored || Object.keys(stored).length === 0) return
      reloadSettings()
    })
    .catch(() => {})

  // ── 自动召回 ────────────────────────────────────────────────────────────────
  ctx.on('system-prompt/assemble', async (_input, context, next) => {
    const assembly = await next()
    if (!settings.autoRecall) return assembly
    try {
      const session = context?.agent?.session
      const messages = typeof session?.deriveMessages === 'function' ? session.deriveMessages() : []
      const lastUser = [...messages]
        .reverse()
        .find((message) => message?.role === 'user' && (!message?.source?.kind || message.source.kind === 'user'))
      const query = extractText(lastUser).trim()
      if (query.length < 2) return assembly

      const snippets = await client.search(query)
      const text = client.formatRecall(snippets)
      if (!text) return assembly

      return {
        ...assembly,
        contexts: [...(assembly?.contexts ?? []), { name: 'cognee:recall', text }],
      }
    } catch (error) {
      log('warn', 'cognee-memory: 自动召回跳过：%s', error instanceof Error ? error.message : String(error))
      return assembly
    }
  })

  // ── 自动捕获 ────────────────────────────────────────────────────────────────
  const sessionStates = new WeakMap()
  const stateFor = (session) => {
    let state = sessionStates.get(session)
    if (!state) {
      state = { messages: [], lastAssistant: '' }
      sessionStates.set(session, state)
    }
    return state
  }

  ctx.on('session/event', (session, event) => {
    if (!settings.autoCapture) return
    try {
      const type = event?.type
      if (type === 'turn/start') {
        const fresh = stateFor(session)
        fresh.messages = []
        fresh.lastAssistant = ''
        return
      }
      if (type === 'user/message' || type === 'assistant/message') {
        const payload = type === 'assistant/message' ? (event.data?.message ?? event.data) : event.data
        if (type === 'user/message' && payload?.source?.kind && payload.source.kind !== 'user') return
        const text = extractText(payload).trim()
        if (!text) return
        const state = stateFor(session)
        if (type === 'user/message') {
          state.messages.push({ role: '用户', text })
        } else {
          // 一轮里助手可能有多条消息（工具调用之间的旁白），只保留最后一条：
          // 那才是这一轮真正的回答，前面的过程叙述写进记忆只会变成噪声。
          state.lastAssistant = text
        }
        return
      }
      if (type !== 'turn/end') return

      const state = stateFor(session)
      const messages = state.messages
      const lastAssistant = state.lastAssistant
      state.messages = []
      state.lastAssistant = ''
      const reason = event.data?.reason?.kind
      if (reason && reason !== 'completed') return

      if (lastAssistant) messages.push({ role: '助手', text: lastAssistant })
      const conversation = messages.map((message) => `${message.role}：${message.text}`).join('\n')
      if (conversation.length < settings.minCaptureChars) return

      const captureText = conversation.slice(0, settings.maxCaptureChars)
      if (settings.captureRetry) {
        void queue.submit(captureText).then((result) => {
          if (result === 'failed') log('warn', 'cognee-memory: 自动捕获提交失败（WAL 写入失败），记忆未能保存')
        })
      } else {
        void client.add(captureText).catch((error) =>
          log('warn', 'cognee-memory: 自动捕获失败：%s', error instanceof Error ? error.message : String(error)),
        )
      }
    } catch (error) {
      log('warn', 'cognee-memory: 捕获钩子异常：%s', error instanceof Error ? error.message : String(error))
    }
  })

  // ── 工具 ────────────────────────────────────────────────────────────────────
  ctx.inject(['tools'], (toolCtx) => {
    const tools = toolCtx.get('tools')
    if (!tools || typeof tools.register !== 'function') {
      log('warn', 'cognee-memory: tools 服务不可用，工具未注册')
      return
    }

    const definitions = [
      {
        name: 'cognee_search',
        description:
          '在本地 Cognee 知识库中检索（向量 + 图谱）。用于回忆用户笔记、文档、项目事实。' +
          '返回命中的原文片段；没有命中时返回空提示。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索词或问题' },
            limit: { type: 'integer', description: '返回条数，默认 3', minimum: 1, maximum: 20 },
            searchType: {
              type: 'string',
              description: 'CHUNKS（默认，快、纯向量）/ SUMMARIES / GRAPH_COMPLETION（走 LLM，较慢）',
              enum: SEARCH_TYPES,
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
        output: TEXT_OUTPUT,
        timeoutMs: 60000,
        async execute(args) {
          const query = typeof args?.query === 'string' ? args.query.trim() : ''
          if (!query) return '请提供检索词。'
          const limit = toPositiveInt(args?.limit, settings.topK)
          const snippets = await client.search(query, limit, 60000)
          if (snippets.length === 0) {
            return `Cognee 中没有找到相关内容（数据集「${settings.datasetName}」可能还没有 cognify 建图，可调用 cognee_cognify）。`
          }
          return snippets
            .map((snippet, index) => `${index + 1}. ${snippet.replace(/\s+/g, ' ').trim()}`)
            .join('\n\n')
        },
      },
      {
        name: 'cognee_remember',
        description:
          '把一条事实或一段笔记写入本地 Cognee 知识库（切片入库，立即可被 add 记录；需 cognify 后才可检索）。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要记住的内容' },
          },
          required: ['text'],
          additionalProperties: false,
        },
        output: TEXT_OUTPUT,
        timeoutMs: 60000,
        async execute(args) {
          const text = typeof args?.text === 'string' ? args.text.trim() : ''
          if (!text) return '请提供要记住的内容。'
          if (settings.captureRetry) {
            const result = await queue.submit(text)
            if (result === 'written') return `已写入 Cognee 数据集「${settings.datasetName}」（${text.length} 字）。`
            if (result === 'queued')
              return `已排队待补写（当前队列 ${queue.size()} 条），服务恢复后自动写入。`
            return '提交失败：WAL 写入失败，记忆未能保存。'
          }
          await client.add(text)
          return `已写入 Cognee 数据集「${settings.datasetName}」（${text.length} 字）。`
        },
      },
      {
        name: 'cognee_cognify',
        description:
          '对当前数据集运行 Cognee 的 cognify：抽取实体与关系、构建知识图谱。' +
          '会调用 LLM，耗时从几十秒到几分钟，不要在对话中途频繁调用。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: TEXT_OUTPUT,
        timeoutMs: 900000,
        async execute() {
          const result = await client.cognify()
          const statuses = Object.values(result ?? {})
            .map((item) => item?.status)
            .filter(Boolean)
          return `已触发 cognify，数据集「${settings.datasetName}」，状态：${statuses.join(', ') || '已提交'}。`
        },
      },
    ]

    for (const definition of definitions) {
      toolCtx.effect(() => tools.register(definition))
    }

    log('info', 'cognee-memory: 已注册 %d 个工具（%s）', definitions.length, client.baseUrl)
  })

  // ── 设置页用的 HTTP 路由 ────────────────────────────────────────────────────
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.get('webServer')
    if (!webServer || typeof webServer.register !== 'function') {
      log('warn', 'cognee-memory: webServer 服务不可用，设置页路由未注册')
      return
    }

    async function state() {
      const key = await client.resolveApiKey().catch(() => '')
      return {
        settings,
        defaults: DEFAULTS,
        searchTypes: SEARCH_TYPES,
        paths: { settingsFile, credentialFile },
        hasApiKey: Boolean(key),
        apiKeyHint: key ? `${key.slice(0, 6)}…${key.slice(-4)}` : '',
        queue: { size: queue.size(), lastError: queueLastError },
      }
    }

    webCtx.effect(() =>
      webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: async (req, res) => {
          const path = (req.url ?? '/').split('?')[0].slice(ROUTE.length) || '/'
          const method = req.method ?? 'GET'
          try {
            if (method === 'GET' && (path === '/config' || path === '/config.json' || path === '/state')) {
              sendJson(res, 200, await state())
              return
            }
            if (method === 'GET' && path === '/queue') {
              sendJson(res, 200, { size: queue.size(), lastError: queueLastError })
              return
            }
            if (method === 'POST' && path === '/flush') {
              const flushed = await queue.flush()
              sendJson(res, 200, { flushed })
              return
            }
            if (method === 'POST' && (path === '/config' || path === '/save')) {
              const body = await readJsonBody(req)
              // 读-改-写：设置页保存不得整文件覆写为归一化键集——M2 起 hub 也会写这个文件
              // （深合并保留未知键），设置页若归一化覆写会把 hub 的自定义键清掉。
              // 归一化只收敛已知键，归一化结果合并回现有文件对象，未知键原样保留。
              const stored = await readSettingsFile(settingsFile)
              const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
              const normalized = normalizeSettings({ ...base, ...body })
              settings = normalizeSettings({ ...settings, ...body })
              client = createCogneeClient({ ...settings, credentialFile })
              await writeSettingsFile({ ...base, ...normalized }, settingsFile)
              sendJson(res, 200, { ok: true, ...(await state()) })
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

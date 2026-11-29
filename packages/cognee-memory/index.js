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
 *
 * 设计取舍：
 *   - 默认 `searchType: 'CHUNKS'`（纯向量，不调 LLM，实测 ~1.5s）；
 *     `GRAPH_COMPLETION` 会再走一次 LLM，慢且返回的是提示词包装，只适合显式检索。
 *   - 召回有超时（默认 3s），超时就放弃注入，绝不阻塞对话。
 *   - 捕获只做 `add`（切片 + 向量化），不自动 `cognify`（建图要走 LLM，贵）。
 *     需要建图时显式调 `cognee_cognify`。
 *   - 鉴权用 Cognee 的 API Key（`X-Api-Key` 头）；Bearer 不接受。
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'cognee-memory'

const DEFAULT_BASE_URL = 'http://localhost:8000'
const DEFAULT_DATASET = 'dsh'
const DEFAULT_CREDENTIAL_FILE = join(homedir(), '.dsh', 'cognee-api-key')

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
  const cognifyCooldownMs = toPositiveInt(options.cognifyCooldownMs, 300000) // 默认 5 分钟
  let lastCognifyAt = 0
  let cognifyInFlight = false

  let cachedKey = options.apiKey ? String(options.apiKey).trim() : ''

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
          '，或设置环境变量 COGNEE_API_KEY。',
      )
    }
    return { 'x-api-key': key, ...extra }
  }

  /** 检索：返回命中的原文片段数组。 */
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
      // 数据集存在但还没 cognify 时，Cognee 返回 404 + NoDataError。
      // 对「自动召回」来说这不是错误，只是暂时没有可检索内容。
      if (res.status === 404) {
        const detail = await res.json().catch(() => ({}))
        const message = String(detail?.detail ?? '')
        if (message.includes('No searchable memory') || message.includes('NoDataError')) return []
        throw new Error(`Cognee search 失败: ${message || 'HTTP 404'}`)
      }
      throw new Error(`Cognee search 失败: HTTP ${res.status}`)
    }
    const data = await res.json()
    const list = Array.isArray(data) ? data : []
    return list
      .map((item) => String(item?.search_result ?? '').trim())
      .filter((text) => text.length > 0)
  }

  /** 捕获：把一段对话文本追加到数据集（切片 + 向量化，不建图）。 */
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
    if (!res.ok) throw new Error(`Cognee add 失败: HTTP ${res.status}`)

    // add 只完成切片入库，数据集仍需 cognify 才有可检索的知识图谱。
    // 这里按冷却时间在后台补一次，避免「写进去了却永远搜不到」。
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
    if (!res.ok) throw new Error(`Cognee cognify 失败: HTTP ${res.status}`)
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

  return { search, add, cognify, formatRecall, baseUrl, datasetName, topK, maxChars }
}

export function apply(ctx, config = {}) {
  const client = createCogneeClient(config)
  const autoRecall = config.autoRecall !== false
  const autoCapture = config.autoCapture !== false
  const minCaptureChars = toPositiveInt(config.minCaptureChars, 40)
  const maxCaptureChars = toPositiveInt(config.maxCaptureChars, 4000)
  const log = (level, ...args) => ctx.logger?.[level]?.(...args)

  // ── 自动召回 ────────────────────────────────────────────────────────────────
  if (autoRecall) {
    ctx.on('system-prompt/assemble', async (_input, context, next) => {
      const assembly = await next()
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
        // 召回失败不能影响正常对话（含超时、Cognee 未启动、key 未配置）
        log('warn', 'cognee-memory: 自动召回跳过：%s', error instanceof Error ? error.message : String(error))
        return assembly
      }
    })
  }

  // ── 自动捕获 ────────────────────────────────────────────────────────────────
  if (autoCapture) {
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
        if (conversation.length < minCaptureChars) return

        void client
          .add(conversation.slice(0, maxCaptureChars))
          .catch((error) =>
            log('warn', 'cognee-memory: 自动捕获失败：%s', error instanceof Error ? error.message : String(error)),
          )
      } catch (error) {
        log('warn', 'cognee-memory: 捕获钩子异常：%s', error instanceof Error ? error.message : String(error))
      }
    })
  }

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
              enum: ['CHUNKS', 'SUMMARIES', 'GRAPH_COMPLETION'],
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
          const limit = toPositiveInt(args?.limit, 3)
          const snippets = await client.search(query, limit, 60000)
          if (snippets.length === 0) {
            return `Cognee 中没有找到相关内容（数据集「${client.datasetName}」可能还没有 cognify 建图，可调用 cognee_cognify）。`
          }
          return snippets
            .map((snippet, index) => `${index + 1}. ${snippet.replace(/\s+/g, ' ').trim()}`)
            .join('\n\n')
        },
      },
      {
        name: 'cognee_remember',
        description:
          '把一条事实或一段笔记写入本地 Cognee 知识库（切片 + 向量化，立即可检索；暂不建图）。' +
          '如需把这些内容纳入知识图谱，之后再调用 cognee_cognify。',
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
          await client.add(text)
          return `已写入 Cognee 数据集「${client.datasetName}」（${text.length} 字）。`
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
          const statuses = Object.values(result ?? {}).map((item) => item?.status).filter(Boolean)
          return `已触发 cognify，数据集「${client.datasetName}」，状态：${statuses.join(', ') || '已提交'}。`
        },
      },
    ]

    for (const definition of definitions) {
      toolCtx.effect(() => tools.register(definition))
    }

    log('info', 'cognee-memory: 已注册 %d 个工具（%s）', definitions.length, client.baseUrl)
  })
}

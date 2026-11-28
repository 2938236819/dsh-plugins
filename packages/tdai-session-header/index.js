/**
 * dsh-tdai-session-header
 *
 * 为什么需要这个插件：DSH 的**自定义** `openai-completions` provider 走普通
 * OpenAI SDK 发请求，只会带 UA 归因头，不会带 `x-deepseek-harness-session-id`。
 * 而 tdai Memory Proxy 靠这个头（或 x-conversation-id / x-session-id 等）判定
 * 「这是哪个会话」，拿不到它的后果是：
 *
 *   - session-init 的开关是 `config.sessionInit.enabled && conversationId && …`，
 *     conversationId 为 null → 团队选择表单根本不弹；
 *   - 注入开关是 `injectedSkipped = !conversationId || …`，同样为 null →
 *     skill / knowledge / tdai-memory 三个注入器全部被跳过。
 *
 * 在 provider 里写死一个静态头只能让所有会话共用一个会话身份（只弹一次表单、
 * 记忆还会串线），所以这里改挂 `llm-pi-ai/request-headers` waterfall：
 * 该 waterfall 的 payload 里带 `sessionId`（见 @deepseek-ai/dsh-llm-pi-ai
 * `requestHeaders()`：`{ provider, model, baseURL, sessionId?, purpose? }`），
 * 正是 dsh-agent-loop 里 `sessionId: this.session.id` 那个值。
 *
 * waterfall 语义（@deepseek-ai/cordis `Events.waterfall`）：监听器收到
 * `(…args, next)`，调用 next() 拿到内层结果；不调用 next() 会否决整条链。
 * 这里只往 Headers 里补一个头，然后原样放行。
 */

export const name = 'tdai-session-header'

/**
 * 插件配置。
 *
 * @typedef {object} Config
 * @property {string} [headerName] 注入的请求头名，默认 `x-deepseek-harness-session-id`
 * @property {string[]} [providers] 只对这些 provider id 生效，默认 `['tdai']`
 * @property {boolean} [logOnce] 首次注入时打一条日志，默认 true
 */

const DEFAULT_HEADER = 'x-deepseek-harness-session-id'
const DEFAULT_PROVIDERS = ['tdai']

export function apply(ctx, config) {
  const headerName = typeof config?.headerName === 'string' && config.headerName.trim()
    ? config.headerName.trim()
    : DEFAULT_HEADER
  const providers = new Set(
    Array.isArray(config?.providers) && config.providers.length > 0
      ? config.providers.filter((p) => typeof p === 'string')
      : DEFAULT_PROVIDERS,
  )
  const logOnce = config?.logOnce !== false
  let announced = false

  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    try {
      const provider = request?.provider
      const sessionId = request?.sessionId
      if (
        providers.has(provider) &&
        typeof sessionId === 'string' &&
        sessionId.trim().length > 0 &&
        typeof headers?.set === 'function'
      ) {
        headers.set(headerName, sessionId.trim())
        if (logOnce && !announced) {
          announced = true
          ctx.logger?.info?.(`tdai-session-header: 已为 provider "${provider}" 注入 ${headerName}=${sessionId.trim()}`)
        }
      }
    } catch (error) {
      // 头注入失败不能影响正常请求：只记录，继续走内层。
      ctx.logger?.warn?.('tdai-session-header: 注入失败: %o', error)
    }
    return next()
  })
}

/**
 * 客户端半部（client.js）的最小渲染/交互测试台。
 *
 * 为什么自己搭：client.js 是宿主注入 React 的浏览器侧模块（`window.__ModuleLoader__.load`），
 * Node 测试里没有 React、也没有 DOM。这里用 vm 加载真文件，配一套**最小 hooks 运行时**
 * （useState/useEffect/useRef/useCallback）+ DOM/定时器桩，把组件树渲染成普通对象树，
 * 好让测试直接点按钮、断言「点了才 POST」这类交互契约。
 *
 * 适用边界：hooks 按「整棵树 DFS 顺序」分配槽位，所以只适合形状稳定的组件树
 * （本插件卡片/行组件都是稳定的；条件渲染只影响 DOM 节点，不影响 hooks 顺序）。
 * 不是通用 React 测试器，不要当 RTL 用。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_PATH = join(HERE, '..', '..', 'client.js')

/** 一个够用的 DOM 元素桩：样式、文本、子节点、事件都记录得住。 */
function createElement(tag = 'div') {
  return {
    tagName: String(tag).toUpperCase(),
    style: {},
    children: [],
    textContent: '',
    isConnected: true,
    childElementCount: 0,
    setAttribute() {},
    getAttribute() {
      return null
    },
    appendChild(child) {
      this.children.push(child)
      this.childElementCount = this.children.length
      return child
    },
    remove() {
      this.isConnected = false
    },
    addEventListener() {},
    removeEventListener() {},
  }
}

/**
 * 加载 client.js 并渲染面板页。
 * @param {object} opts
 * @param {string} [opts.locale] 语言：'zh' | 'en'
 * @param {object} opts.config   GET /config 的返回（会被本地 POST 直接改写，模拟落盘）
 * @param {object} [opts.snapshot] GET /status/detail 的返回
 * @returns {Promise<object>} 交互 API
 */
export async function mountPanel({ locale = 'zh', config, snapshot, failSave = false } = {}) {
  const source = readFileSync(CLIENT_PATH, 'utf8')
  const requests = []
  const timers = []
  let timerId = 0

  const configState = config ?? {
    hub: { providers: { cognee: { enabled: true, tier: 'standard' }, tdai: { enabled: true, tier: 'standard', baseUrl: 'http://localhost:8096', serviceId: 'default', apiKeyHint: '' } } },
    cognee: { baseUrl: 'http://localhost:8000', datasetName: 'dsh', apiKeyHint: 'sk-sec…7890' },
  }
  const snapshotState = snapshot ?? {
    aggregate: 'healthy',
    providers: {
      cognee: { status: 'healthy', layers: {} },
      tdai: { status: 'healthy', layers: {} },
    },
    events: [],
  }

  /** fetch 桩：读路由返回本地状态；POST /config 就地改写状态（模拟宿主落盘 + 归一化）。 */
  const fakeFetch = async (url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase()
    let body = null
    if (typeof init.body === 'string') {
      try { body = JSON.parse(init.body) } catch { body = init.body }
    }
    const path = String(url).replace(/^.*\/memory-hub/, '')
    requests.push({ method, path, url: String(url), body })

    // 返回深拷贝：真实 HTTP 是序列化过去的；直接回 live 对象会让客户端 state 与服务端状态共享引用，
    // 掩盖「保存失败后草稿仍脏」这类语义（round 3 的测试就是这么抓到的）。
    const json = (obj, ok = true, status = 200) => ({
      ok,
      status,
      json: async () => JSON.parse(JSON.stringify(obj ?? null)),
    })

    if (method === 'POST' && path === '/config') {
      const hubPatch = body?.hub?.providers
      if (hubPatch) {
        for (const [providerId, patch] of Object.entries(hubPatch)) {
          const prev = configState.hub.providers[providerId] ?? {}
          const { apiKey, ...rest } = patch ?? {}
          configState.hub.providers[providerId] = {
            ...prev,
            ...rest,
            ...(apiKey ? { apiKeyHint: `${String(apiKey).slice(0, 4)}…${String(apiKey).slice(-4)}` } : {}),
          }
        }
      }
      if (body?.cognee) {
        const { apiKey, ...rest } = body.cognee
        configState.cognee = {
          ...configState.cognee,
          ...rest,
          ...(apiKey ? { apiKeyHint: `${String(apiKey).slice(0, 6)}…${String(apiKey).slice(-4)}` } : {}),
        }
      }
      if (failSave) return json({ error: 'boom' }, false, 500)
      return json({ ok: true, hub: configState.hub })
    }
    if (method === 'POST' && path === '/check') return json(snapshotState)
    if (path === '/config') return json(configState)
    if (path === '/status/detail' || path === '/status') return json(snapshotState)
    return json({ error: `unexpected ${method} ${path}` }, false, 404)
  }

  /* ---- 最小 hooks 运行时 ---- */
  let hooks = []
  let cursor = 0
  let dirty = false
  let pendingEffects = []
  const hook = (i) => (hooks[i] ??= { deps: undefined, value: undefined, cleanup: null })

  const React = {
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length ? children : undefined },
    }),
    useState(init) {
      const i = cursor++
      const cell = hook(i)
      if (cell.value === undefined) cell.value = typeof init === 'function' ? init() : init
      return [cell.value, (next) => {
        cell.value = typeof next === 'function' ? next(cell.value) : next
        dirty = true
      }]
    },
    useEffect(fn, deps) {
      const i = cursor++
      const cell = hook(i)
      // 注意：deps=[] 只该跑一次——别在这里写 deps.length === 0（那会让轮询 effect 每轮重挂）。
      const changed = cell.deps === undefined || !deps
        || deps.some((dep, k) => dep !== cell.deps[k])
      if (changed) {
        cell.deps = deps
        pendingEffects.push({ cell, fn })
      }
    },
    useRef(init) {
      const i = cursor++
      const cell = hook(i)
      if (cell.value === undefined) cell.value = { current: init }
      return cell.value
    },
    useCallback(fn, deps) {
      // 照 React 语义按 deps 记忆化：否则 deps=[refresh] 的轮询 effect 每轮都会重跑。
      const i = cursor++
      const cell = hook(i)
      const changed = cell.deps === undefined || !deps || deps.some((dep, k) => dep !== cell.deps[k])
      if (changed) {
        cell.value = fn
        cell.deps = deps
      }
      return cell.value
    },
  }

  const documentStub = {
    visibilityState: 'visible',
    documentElement: { style: { setProperty() {}, removeProperty() {} } },
    body: createElement('body'),
    createElement: (tag) => createElement(tag),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  }

  let pluginEntry = null
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    String,
    Number,
    Object,
    Array,
    Promise,
    setTimeout: (fn, ms) => {
      const id = ++timerId
      timers.push({ id, fn, at: ms })
      return id
    },
    clearTimeout: (id) => {
      const idx = timers.findIndex((t) => t.id === id)
      if (idx >= 0) timers.splice(idx, 1)
    },
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(0); return 0 },
    fetch: fakeFetch,
    document: documentStub,
    getComputedStyle: () => ({ backgroundColor: '' }),
    window: { __ModuleLoader__: { load: (entry) => { pluginEntry = entry } } },
  }
  vm.runInNewContext(source, sandbox)
  if (!pluginEntry) throw new Error('client.js 未通过 __ModuleLoader__ 注册')
  const plugin = pluginEntry.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require(${id})`)
  })

  /* ---- 渲染 ---- */
  const cleanups = []
  let mainComponent = null
  const ctx = {
    locale: { register: () => () => {}, getLocale: () => ({ id: locale }) },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return () => {}
    },
    on: () => () => {},
    slots: {
      inject: (_name, cb) => cb(),
      register: (meta, component) => {
        if (meta.name === 'main') mainComponent = component
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  if (!mainComponent) throw new Error('main 面板未注册')

  const settle = async (ticks = 6) => {
    for (let k = 0; k < ticks; k++) await new Promise((resolve) => setImmediate(resolve))
  }

  function expand(node) {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') return expand(node.type(node.props))
    const children = node.props?.children
    return children ? { ...node, props: { ...node.props, children: children.map(expand) } } : node
  }

  let tree = null
  async function render() {
    for (let pass = 0; pass < 10; pass++) {
      cursor = 0
      dirty = false
      pendingEffects = []
      tree = expand(mainComponent())
      for (const { cell, fn } of pendingEffects) {
        cell.cleanup?.()
        const dispose = fn()
        cell.cleanup = typeof dispose === 'function' ? dispose : null
      }
      await settle(2)
      if (!dirty) break
    }
    return tree
  }

  const flatten = () => {
    const out = []
    const walk = (node) => {
      if (node == null || typeof node !== 'object') return
      if (Array.isArray(node)) return node.forEach(walk)
      out.push(node)
      const children = node.props?.children
      if (children) walk(children)
    }
    walk(tree)
    return out
  }

  const textOf = (node) => {
    const parts = []
    const walk = (n) => {
      if (n == null || n === false || n === true) return
      if (typeof n === 'string' || typeof n === 'number') { parts.push(String(n)); return }
      if (Array.isArray(n)) return n.forEach(walk)
      if (typeof n === 'object') walk(n.props?.children)
    }
    walk(node)
    return parts.join('')
  }

  const byClass = (name) => flatten().filter((n) => String(n.props?.className ?? '').split(/\s+/).includes(name))
  const buttons = () => flatten().filter((n) => n.type === 'button')
  const inputs = () => flatten().filter((n) => n.type === 'input')

  /** 设输入框的值（等价于用户键入：触发 onChange 后再渲染）。 */
  async function type(input, value) {
    input.props.onChange?.({ target: { value } })
    await render()
  }

  /** 点按钮（触发 onClick 后把异步链路跑完再渲染）。 */
  async function click(button) {
    await button.props.onClick?.({ stopPropagation() {} })
    await settle()
    await render()
  }

  /** 推进假定时器（毫秒）：用于「已保存 ✓」1.5s 回退这类断言。 */
  async function advance(ms) {
    const due = timers.filter((t) => t.at <= ms)
    for (const t of due) {
      timers.splice(timers.indexOf(t), 1)
      t.fn()
    }
    await render()
  }

  await render()

  return {
    tree: () => tree,
    flatten,
    byClass,
    buttons,
    inputs,
    textOf,
    type,
    click,
    advance,
    render,
    settle,
    requests,
    document: documentStub,
    config: configState,
    snapshot: snapshotState,
    locale,
    dispose: () => { for (const fn of cleanups) { try { fn() } catch { /* noop */ } } },
  }
}

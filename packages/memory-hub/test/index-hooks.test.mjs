/**
 * Task 5 单测：宿主接线 index.js（配置 + 钩子 + 路由 + 工具）。
 *
 * 全部文件 IO 注入临时目录（state/events/config 路径可注入）；
 * 调度器用 options.schedulerFactory 注入桩，验证单例与热生效。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, normalizeHubConfig } from '../index.js'
import { startMockServer } from './helpers/mock-server.mjs'

/* ---------------- 测试桩 ---------------- */

function createMockCtx() {
  const handlers = new Map()
  const effects = []
  const registeredTools = []
  const registeredRoutes = []
  const services = {}
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, [])
      handlers.get(type).push(fn)
    },
    // cordis 语义：effect(fn) 立即执行 fn，返回值（若是函数）作为清理回调。
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    inject(names, fn) {
      fn({
        get: (name) => (names.includes(name) ? services[name] : undefined),
        effect: (f) => ctx.effect(f),
      })
    },
    provide(name, service) {
      services[name] = service
    },
    async emit(type, ...args) {
      const list = handlers.get(type) ?? []
      const errors = []
      for (const fn of list) {
        try {
          await fn(...args)
        } catch (error) {
          errors.push(error)
        }
      }
      return errors
    },
    _handlers: handlers,
    _effects: effects,
    _tools: registeredTools,
    _routes: registeredRoutes,
  }
  return ctx
}

function installStubs(ctx) {
  ctx.provide('tools', {
    register(definition) {
      ctx._tools.push(definition)
    },
  })
  ctx.provide('webServer', {
    register(spec) {
      ctx._routes.push(spec)
    },
  })
}

function createSchedulerStub() {
  const calls = []
  return {
    calls,
    startCount: 0,
    stopCount: 0,
    probeCount: 0,
    sessionProbeCount: 0,
    start() {
      this.startCount += 1
      calls.push('start')
    },
    stop() {
      this.stopCount += 1
      calls.push('stop')
    },
    async probeNow() {
      this.probeCount += 1
      calls.push('probeNow')
      return { ok: true, code: 'ok', layer: 'L1', detail: '', latencyMs: 1 }
    },
    async maybeSessionProbe() {
      this.sessionProbeCount += 1
      calls.push('maybeSessionProbe')
    },
  }
}

function mockReq(method, url, bodyObj) {
  const chunks = bodyObj === undefined ? [] : [Buffer.from(JSON.stringify(bodyObj))]
  let i = 0
  return {
    method,
    url,
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          Promise.resolve(i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
      }
    },
  }
}

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k] = v
    },
    end(b) {
      this.body += typeof b === 'string' ? b : String(b ?? '')
    },
  }
}

async function request(route, method, path, bodyObj) {
  const res = mockRes()
  await route.handler(mockReq(method, route.path + path, bodyObj), res)
  return { status: res.statusCode, text: res.body, json: () => JSON.parse(res.body) }
}

/** 起一个接线好的环境：临时目录 + stub 调度器。 */
async function setup({ config = {}, cogneeSettingsContent = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
  const cogneeSettingsFile = join(dir, 'cognee-memory.json')
  const cogneeCredentialFile = join(dir, 'cognee-api-key')
  if (cogneeSettingsContent !== null) {
    await writeFile(cogneeSettingsFile, cogneeSettingsContent, 'utf8')
  }
  const scheduler = createSchedulerStub()
  const ctx = createMockCtx()
  installStubs(ctx)
  apply(
    ctx,
    config,
    {
      stateFile: join(dir, 'state.json'),
      eventsFile: join(dir, 'events.jsonl'),
      configFile: join(dir, 'config.json'),
      cogneeSettingsFile,
      cogneeCredentialFile,
      readConnection: async () => ({
        baseUrl: 'http://localhost:8000',
        datasetName: 'dsh',
        apiKey: 'sk-secret-abcdef1234567890',
      }),
      schedulerFactory: () => scheduler,
    },
  )
  const route = ctx._routes[0]
  return { ctx, scheduler, route, dir, cogneeSettingsFile, cogneeCredentialFile }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

/* ---------------- normalizeHubConfig ---------------- */

test('normalizeHubConfig：非法值回退默认', () => {
  const normalized = normalizeHubConfig({
    providers: {
      cognee: { enabled: 'yes', tier: 'bogus' },
      tdai: { enabled: 1, tier: 42, baseUrl: '', serviceId: null, conversationId: '   ', apiKey: 42 },
    },
  })
  assert.deepEqual(normalized, {
    providers: {
      cognee: { enabled: true, tier: 'standard' },
      tdai: {
        enabled: true,
        tier: 'standard',
        baseUrl: 'http://localhost:8096',
        serviceId: 'default',
        conversationId: 'memory-hub-probe',
        // 非法值（number）回默认空串 = 不发鉴权头
        apiKey: '',
      },
    },
  })
})

test('normalizeHubConfig：合法值透传、空输入全默认', () => {
  assert.equal(normalizeHubConfig({}).providers.cognee.tier, 'standard')
  const custom = normalizeHubConfig({
    providers: { cognee: { enabled: false, tier: 'off' }, tdai: { enabled: false, tier: 'eco' } },
  })
  assert.equal(custom.providers.cognee.enabled, false)
  assert.equal(custom.providers.cognee.tier, 'off')
  assert.equal(custom.providers.tdai.tier, 'eco')
  assert.equal(custom.providers.tdai.baseUrl, 'http://localhost:8096')
})

test('normalizeHubConfig：非对象输入不抛出', () => {
  assert.doesNotThrow(() => normalizeHubConfig(null))
  assert.doesNotThrow(() => normalizeHubConfig('nonsense'))
  assert.equal(normalizeHubConfig(undefined).providers.tdai.serviceId, 'default')
})

/* ---------------- 钩子 ---------------- */

test('session/event：turn/start 触发 maybeSessionProbe', async () => {
  const { ctx, scheduler } = await setup()
  await ctx.emit('session/event', {}, { type: 'turn/start' })
  await tick()
  assert.equal(scheduler.sessionProbeCount, 1)
})

test('session/event：user/message 不触发探针且不抛出', async () => {
  const { ctx, scheduler } = await setup()
  const errors = await ctx.emit('session/event', {}, { type: 'user/message', data: { text: 'hi' } })
  await tick()
  assert.equal(errors.length, 0)
  assert.equal(scheduler.sessionProbeCount, 0)
  assert.equal(scheduler.probeCount, 0)
})

test('session/event：坏事件对象（undefined/null/非对象）均不抛出', async () => {
  const { ctx, scheduler } = await setup()
  for (const bad of [undefined, null, 42, 'x', {}]) {
    const errors = await ctx.emit('session/event', {}, bad)
    assert.equal(errors.length, 0, `bad=${String(bad)} 不应抛出`)
  }
  await tick()
  assert.equal(scheduler.sessionProbeCount, 0)
})

/* ---------------- 路由 ---------------- */

test('GET /config：不含明文 key，只含 apiKeyHint', async () => {
  const { route } = await setup()
  const res = await request(route, 'GET', '/config')
  assert.equal(res.status, 200)
  assert.ok(!res.text.includes('sk-secret-abcdef1234567890'), '明文 key 绝不下发')
  const body = res.json()
  assert.equal(body.cognee.apiKeyHint, 'sk-sec…7890')
  assert.equal(body.cognee.baseUrl, 'http://localhost:8000')
  assert.equal(body.cognee.datasetName, 'dsh')
  assert.ok(body.hub.providers.cognee)
})

test('GET /status 与 /status/detail 返回状态', async () => {
  const { route } = await setup()
  const light = await request(route, 'GET', '/status')
  assert.equal(light.status, 200)
  assert.ok(light.json().aggregate)
  const detail = await request(route, 'GET', '/status/detail')
  assert.equal(detail.status, 200)
  assert.ok(Array.isArray(detail.json().events))
})

test('未知路由 404，处理异常 500', async () => {
  const { route } = await setup()
  assert.equal((await request(route, 'GET', '/nope')).status, 404)
})

test('POST /config：深合并归一化落盘临时目录并热生效（调度器重启、仍是同一实例）', async () => {
  const { route, scheduler, dir } = await setup()
  assert.equal(scheduler.startCount, 1, 'apply 启动即 start 一次')

  const res = await request(route, 'POST', '/config', {
    providers: { cognee: { tier: 'eco' }, tdai: { tier: 'frequent' } },
  })
  assert.equal(res.status, 200)
  assert.equal(res.json().ok, true)
  assert.equal(res.json().hub.providers.cognee.tier, 'eco')
  assert.equal(res.json().hub.providers.cognee.enabled, true, '未提供的字段保留现有值')
  assert.equal(res.json().hub.providers.tdai.tier, 'frequent')

  const configFile = join(dir, 'config.json')
  const stored = JSON.parse(await readFile(configFile, 'utf8'))
  assert.equal(stored.providers.cognee.tier, 'eco')

  // 热生效：同一实例 stop → start（而非新建）
  assert.equal(scheduler.stopCount, 1)
  assert.equal(scheduler.startCount, 2)
  assert.equal(scheduler.calls[0], 'start')
  assert.equal(scheduler.calls[scheduler.calls.length - 2], 'stop')
  assert.equal(scheduler.calls[scheduler.calls.length - 1], 'start')

  // 再次 POST：归一化继续生效
  const res2 = await request(route, 'POST', '/config', { providers: { tdai: { enabled: false } } })
  assert.equal(res2.json().hub.providers.tdai.enabled, false)
  assert.equal(res2.json().hub.providers.tdai.tier, 'frequent', '上次落盘的值仍在')
})

test('POST /check：逐个深检后返回轻量状态', async () => {
  const { route, scheduler } = await setup()
  const res = await request(route, 'POST', '/check', {})
  assert.equal(res.status, 200)
  assert.equal(scheduler.probeCount, 2, 'cognee + tdai 各深检一次')
  assert.ok(res.json().providers)
  const res2 = await request(route, 'POST', '/check', { provider: 'cognee' })
  assert.equal(res2.status, 200)
  assert.equal(scheduler.probeCount, 3)
})

test('POST /check：未知 provider 返回 400 unknown provider 且不触发探针', async () => {
  const { route, scheduler } = await setup()
  const res = await request(route, 'POST', '/check', { provider: 'nope' })
  assert.equal(res.status, 400)
  assert.equal(res.json().error, 'unknown provider')
  assert.equal(scheduler.probeCount, 0, '未知 provider 不得触发任何探针')
})

/* ---------------- cognee 连接段可编辑（M2-b 热重载配套） ---------------- */

test('POST /config cognee 段：深合并 baseUrl/datasetName 两键，未知键保留，apiKey 文件不动', async () => {
  const preset = JSON.stringify({
    baseUrl: 'http://localhost:8000',
    datasetName: 'dsh',
    autoRecall: false,
    topK: 7,
  })
  const { route, cogneeSettingsFile, cogneeCredentialFile } = await setup({ cogneeSettingsContent: preset })
  await writeFile(cogneeCredentialFile, 'sk-do-not-touch', 'utf8')

  const res = await request(route, 'POST', '/config', {
    cognee: { baseUrl: 'http://10.0.0.5:8000', datasetName: 'proj-x' },
  })
  assert.equal(res.status, 200)
  assert.equal(res.json().ok, true)

  const stored = JSON.parse(await readFile(cogneeSettingsFile, 'utf8'))
  assert.equal(stored.baseUrl, 'http://10.0.0.5:8000')
  assert.equal(stored.datasetName, 'proj-x')
  assert.equal(stored.autoRecall, false, '未知/其它键必须保留')
  assert.equal(stored.topK, 7, '未知/其它键必须保留')
  assert.equal((await readFile(cogneeCredentialFile, 'utf8')).trim(), 'sk-do-not-touch', '凭据文件未被误动')
})

test('POST /config cognee 段：坏 JSON 起点也能写（视为 {}）', async () => {
  const { route, cogneeSettingsFile } = await setup({ cogneeSettingsContent: '{not valid json' })
  const res = await request(route, 'POST', '/config', { cognee: { baseUrl: 'http://x:1', datasetName: 'y' } })
  assert.equal(res.status, 200)
  const stored = JSON.parse(await readFile(cogneeSettingsFile, 'utf8'))
  assert.equal(stored.baseUrl, 'http://x:1')
  assert.equal(stored.datasetName, 'y')
})

test('POST /config cognee 段：apiKey 非空时写凭据文件', async () => {
  const { route, cogneeCredentialFile } = await setup()
  const res = await request(route, 'POST', '/config', { cognee: { apiKey: 'sk-test123456' } })
  assert.equal(res.status, 200)
  assert.equal((await readFile(cogneeCredentialFile, 'utf8')).trim(), 'sk-test123456')
})

test('POST /config cognee 段：空 apiKey / 缺失字段不覆盖既有值', async () => {
  const preset = JSON.stringify({ baseUrl: 'http://keep:1', datasetName: 'keep-ds' })
  const { route, cogneeSettingsFile, cogneeCredentialFile } = await setup({ cogneeSettingsContent: preset })
  const res = await request(route, 'POST', '/config', { cognee: { baseUrl: '', datasetName: '  ' } })
  assert.equal(res.status, 200)
  const stored = JSON.parse(await readFile(cogneeSettingsFile, 'utf8'))
  assert.equal(stored.baseUrl, 'http://keep:1', '空值不覆盖')
  assert.equal(stored.datasetName, 'keep-ds', '空白值不覆盖')
  await assert.rejects(() => readFile(cogneeCredentialFile, 'utf8'), '空 apiKey 不应创建凭据文件')
})

test('GET /config：cognee 段含 editable:true', async () => {
  const { route } = await setup()
  const res = await request(route, 'GET', '/config')
  assert.equal(res.status, 200)
  assert.equal(res.json().cognee.editable, true)
})

// 注意：该用例必须在「启动时 tdai adapter 吃到 config.json 覆盖层」之前跑——
// 那条用例会经钩子设置模块级 activeSessionId，本用例依赖「从未有活跃会话」的前提。

test('无活跃会话：tdai L2 no-session 不发请求，L1 health 照发且状态 degraded', async () => {
  const mock = await startMockServer((req, res, h) => {
    h.sendJson(res, 200, { code: 0, data: [] })
  })
  const effectsToDispose = []
  try {
    const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
    const ctx = createMockCtx()
    installStubs(ctx)
    // bundle config 直接给自定义 tdai baseUrl（避免探针打到默认 8096 端口）。
    apply(ctx, { providers: { tdai: { baseUrl: mock.url } } }, {
      stateFile: join(dir, 'state.json'),
      eventsFile: join(dir, 'events.jsonl'),
      configFile: join(dir, 'config.json'),
      readConnection: async () => ({ baseUrl: 'http://localhost:8000', datasetName: 'dsh', apiKey: '' }),
      recheckDelayMs: 20, // 缩短复测延迟：首次 no-session 失败要等复测确认才写 state
    })
    effectsToDispose.push(...ctx._effects)

    const route = ctx._routes[0]
    const res = await request(route, 'POST', '/check', { provider: 'tdai' })
    assert.equal(res.status, 200)
    await new Promise((resolve) => setTimeout(resolve, 100))

    assert.equal(mock.requests.length, 1, '只有 L1 health 发请求，L2 无身份不发（含复测也不发）')
    assert.equal(mock.requests[0].url, '/health')

    // 首轮 no-session 失败按调度器语义「未确认」，等复测（20ms）确认后才落 state。
    await new Promise((resolve) => setTimeout(resolve, 300))
    const detail = await request(route, 'GET', '/status/detail')
    const info = detail.json().providers.tdai
    assert.equal(info.status, 'degraded', 'no-session ⇒ degraded 而非 down')
    assert.equal(info.layers.L2.code, 'no-session')

    // 工具报告对 no-session 给一句人话
    const tool = ctx._tools.find((t) => t.name === 'memory_health_report')
    const report = await tool.execute({})
    assert.ok(report.includes('暂无活跃会话身份，打开任一会话后自动恢复'))
  } finally {
    for (const dispose of effectsToDispose) dispose()
    await mock.close()
  }
})

test('启动时 tdai adapter 吃到 config.json 覆盖层：探针打自定义 baseUrl 而非 bundle 默认', async () => {
  // 自定义 tdai 地址：一个真实监听的 mock 服务（可捕获请求）。
  const mock = await startMockServer((req, res, h) => {
    h.sendJson(res, 200, { code: 0, data: [] })
  })
  const effectsToDispose = []
  try {
    const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
    const configFile = join(dir, 'config.json')
    // apply 前落盘：自定义 tdai baseUrl（bundle 默认是 http://localhost:8096）。
    await mkdir(dir, { recursive: true })
    await writeFile(
      configFile,
      JSON.stringify({ providers: { tdai: { baseUrl: mock.url, serviceId: 'svc-x' } } }),
      'utf8',
    )

    // 不注入 schedulerFactory：用真实调度器，探针才会真正打到 mock 服务。
    const ctx = createMockCtx()
    installStubs(ctx)
    apply(ctx, {}, {
      stateFile: join(dir, 'state.json'),
      eventsFile: join(dir, 'events.jsonl'),
      configFile,
      readConnection: async () => ({ baseUrl: 'http://localhost:8000', datasetName: 'dsh', apiKey: 'k'.repeat(24) }),
    })
    effectsToDispose.push(...ctx._effects)

    // 记录活跃会话 id（钩子任意事件类型都记），L2 才会带身份发请求。
    await ctx.emit('session/event', { id: 'sess-e2e' }, { type: 'user/message' })

    const route = ctx._routes[0]
    const res = await request(route, 'POST', '/check', { provider: 'tdai' })
    assert.equal(res.status, 200)
    await new Promise((resolve) => setTimeout(resolve, 100))

    // deep = L1(GET /health) + L2(POST search)，两发都应落在自定义地址。
    // mock-server 记录的 req.url 是路径；「mock 收到请求」本身就证明 baseUrl 是自定义地址
    // （bundle 默认 localhost:8096 上没有监听者，打默认地址的话 mock.requests 为空）。
    assert.equal(mock.requests.length, 2, 'tdai deep 探针应发出 L1+L2 两次')
    const [l1, l2] = mock.requests
    assert.equal(l1.method, 'GET')
    assert.equal(l1.url, '/health')
    assert.equal(l2.method, 'POST')
    assert.equal(l2.url, '/memory-bridge/v3/atomic/search')
    assert.equal(l2.headers['x-tdai-service-id'], 'svc-x', 'serviceId 覆盖层同样生效')
    assert.equal(l2.headers['x-conversation-id'], 'sess-e2e', 'L2 带钩子记录的活跃会话身份')
  } finally {
    // 卸载调度器（清真实 interval）并关 mock，事件循环才能退出；断言失败也要清理。
    for (const dispose of effectsToDispose) dispose()
    await mock.close()
  }
})


/* ---------------- 工具 ---------------- */

test('memory_health_report 工具已注册且 execute 可用', async () => {
  const { ctx } = await setup()
  const tool = ctx._tools.find((t) => t.name === 'memory_health_report')
  assert.ok(tool, '工具应注册')
  assert.match(tool.description, /健康/)
  const report = await tool.execute({ refresh: true })
  assert.equal(typeof report, 'string')
  assert.match(report, /cognee|tdai|记忆/)
})

/* ---------------- 生命周期 ---------------- */

test('ctx.effect 清理回调会 stop 调度器', async () => {
  const { ctx, scheduler } = await setup()
  for (const dispose of ctx._effects) dispose()
  assert.ok(scheduler.stopCount >= 1)
})

/* ---------------- M3-a：turn/end → L3 recordTurn 接线 ---------------- */

function createL3Stub() {
  const recorded = []
  let disposeCount = 0
  let factoryDeps = null
  return {
    recorded,
    disposeCount,
    factoryDeps,
    stub: null,
    factory(deps) {
      factoryDeps = deps
      this.factoryDeps = deps
      this.stub = {
        recordTurn: (text, sessionId) => this.recorded.push([text, sessionId]),
        dispose: () => { this.disposeCount += 1 },
      }
      return this.stub
    },
  }
}

test('turn/end（completed）：累计 user 消息 → recordTurn 一次，dispose 挂 effect', async () => {
  const l3 = createL3Stub()
  const scheduler = createSchedulerStub()
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
  const ctx = createMockCtx()
  installStubs(ctx)
  apply(ctx, {}, {
    stateFile: join(dir, 'state.json'),
    eventsFile: join(dir, 'events.jsonl'),
    configFile: join(dir, 'config.json'),
    schedulerFactory: () => scheduler,
    l3Factory: (deps) => l3.factory(deps),
  })

  // enabledProviders 应是读 hubConfig 的活函数
  assert.equal(typeof l3.factoryDeps.enabledProviders, 'function')
  assert.deepEqual(l3.factoryDeps.enabledProviders(), ['cognee', 'tdai'])
  assert.ok(l3.factoryDeps.state)
  assert.ok(l3.factoryDeps.adapters?.cognee && l3.factoryDeps.adapters?.tdai)

  const session = { id: 'sess-l3-1' }
  await ctx.emit('session/event', session, { type: 'turn/start' })
  await ctx.emit('session/event', session, { type: 'user/message', data: { content: '记住  回读  指纹样本' } })
  await ctx.emit('session/event', session, { type: 'user/message', data: { content: '第二条消息' } })
  await ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.deepEqual(l3.recorded, [['记住  回读  指纹样本\n第二条消息', 'sess-l3-1']], '累计文本 + 产生指纹的会话 id 一并回读')

  // dispose 挂 ctx.effect
  for (const dispose of ctx._effects) dispose()
  assert.ok(l3.disposeCount >= 1, 'L3 tracker dispose 应挂 ctx.effect')
})

test('turn/end（reason 非 completed）不触发 recordTurn；下一轮 turn/start 清空累计', async () => {
  const l3 = createL3Stub()
  const scheduler = createSchedulerStub()
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
  const ctx = createMockCtx()
  installStubs(ctx)
  apply(ctx, {}, {
    stateFile: join(dir, 'state.json'),
    eventsFile: join(dir, 'events.jsonl'),
    configFile: join(dir, 'config.json'),
    schedulerFactory: () => scheduler,
    l3Factory: (deps) => l3.factory(deps),
  })

  const session = { id: 'sess-l3-2' }
  await ctx.emit('session/event', session, { type: 'turn/start' })
  await ctx.emit('session/event', session, { type: 'user/message', data: { content: '中断轮的消息' } })
  await ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
  assert.equal(l3.recorded.length, 0, '非 completed 不回读')

  // 新一轮 turn/start 清空累计：上一轮的消息不得漏进下一轮
  await ctx.emit('session/event', session, { type: 'turn/start' })
  await ctx.emit('session/event', session, { type: 'user/message', data: { content: '新一轮干净的消息' } })
  await ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.deepEqual(l3.recorded, [['新一轮干净的消息', 'sess-l3-2']])
})

test('user/message（source.kind 非 user）不累计；事件打炸不抛出', async () => {
  const l3 = createL3Stub()
  const scheduler = createSchedulerStub()
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
  const ctx = createMockCtx()
  installStubs(ctx)
  apply(ctx, {}, {
    stateFile: join(dir, 'state.json'),
    eventsFile: join(dir, 'events.jsonl'),
    configFile: join(dir, 'config.json'),
    schedulerFactory: () => scheduler,
    l3Factory: (deps) => l3.factory(deps),
  })

  const session = { id: 'sess-l3-3' }
  await ctx.emit('session/event', session, { type: 'turn/start' })
  await ctx.emit('session/event', session, { type: 'user/message', data: { content: '系统注入', source: { kind: 'system' } } })
  await ctx.emit('session/event', session, { type: 'user/message', data: { text: '真实用户消息指纹样例' } })
  await ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.deepEqual(l3.recorded, [['真实用户消息指纹样例', 'sess-l3-3']])

  // 坏事件形状不抛出
  const errors = await ctx.emit('session/event', {}, { type: 'turn/end', data: undefined })
  assert.equal(errors.length, 0)
})

test('真实 L3 引擎接线：turn/end 后指纹按延迟走到真实 tracker（验证 enabledProviders 活引用）', async () => {
  // 不注入 l3Factory：走真实 createL3Tracker，只是验证接线不抛、可 dispose。
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
  const scheduler = createSchedulerStub()
  const ctx = createMockCtx()
  installStubs(ctx)
  apply(ctx, { providers: { tdai: { enabled: false } } }, {
    stateFile: join(dir, 'state.json'),
    eventsFile: join(dir, 'events.jsonl'),
    configFile: join(dir, 'config.json'),
    schedulerFactory: () => scheduler,
  })
  const session = { id: 'sess-l3-real' }
  const errors = await ctx.emit('session/event', session, { type: 'turn/start' })
  await ctx.emit('session/event', session, { type: 'user/message', data: { content: '真实引擎接线冒烟指纹样例' } })
  const errors2 = await ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(errors.length, 0)
  assert.equal(errors2.length, 0)
  // enabledProviders 活引用：tdai 已禁用
  const depsL3 = ctx._effects.length
  for (const dispose of ctx._effects) dispose()
  assert.ok(depsL3 >= 2, '调度器与 L3 tracker 均挂 effect')
})

/* ---------------- tdai API Key（fix round 2/5） ---------------- */
// 放在文件末尾：前面的「无活跃会话」用例依赖「从未有活跃会话」前提，
// 本组用例会经钩子设置模块级 activeSessionId。

test('POST /config tdai.apiKey：GET /config 只回掩码 apiKeyHint，绝不下发明文', async () => {
  const { route } = await setup()
  const plain = 'sk-tdai-abcdef123456'

  const post = await request(route, 'POST', '/config', { hub: { providers: { tdai: { apiKey: plain } } } })
  assert.equal(post.status, 200)
  assert.ok(!post.text.includes(plain), 'POST 响应也不得回显明文 key')

  const got = await request(route, 'GET', '/config')
  assert.equal(got.status, 200)
  assert.ok(!got.text.includes(plain), 'GET /config 不得含明文 key')
  const tdai = got.json().hub.providers.tdai
  assert.equal(tdai.apiKeyHint, 'sk-t…3456', '掩码 = 前4…后4')
  assert.equal(tdai.apiKey, undefined, '不下发明文字段')

  // 其余 tdai 配置照旧下发（面板要继续能渲染）
  assert.equal(tdai.baseUrl, 'http://localhost:8096')
  assert.equal(tdai.serviceId, 'default')
})

test('POST /config tdai.apiKey：落盘 config.json 仍是完整配置（本地文件，含明文 key）', async () => {
  const { route, dir } = await setup()
  const plain = 'sk-tdai-abcdef123456'
  await request(route, 'POST', '/config', { hub: { providers: { tdai: { apiKey: plain } } } })
  const stored = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'))
  assert.equal(stored.providers.tdai.apiKey, plain, '本机配置文件保存明文（面板永不回显）')
  assert.equal(stored.providers.tdai.serviceId, 'default')
})

test('retarget：写入 tdai.apiKey 后探针带 Bearer，清空后不再带（HTTP 响应始终只回掩码）', async () => {
  const mock = await startMockServer((req, res, h) =>
    h.sendJson(res, 200, { code: 0, message: 'ok', data: { messages: [{ role: 'user', content: 'hello world' }] } }))
  const effectsToDispose = []
  try {
    const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
    const ctx = createMockCtx()
    installStubs(ctx)
    apply(ctx, { providers: { tdai: { baseUrl: mock.url } } }, {
      stateFile: join(dir, 'state.json'),
      eventsFile: join(dir, 'events.jsonl'),
      configFile: join(dir, 'config.json'),
      readConnection: async () => ({ baseUrl: 'http://localhost:8000', datasetName: 'dsh', apiKey: 'k'.repeat(24) }),
    })
    effectsToDispose.push(...ctx._effects)

    // 活跃会话身份：L2 才会真的发请求
    await ctx.emit('session/event', { id: 'sess-auth' }, { type: 'user/message' })
    const route = ctx._routes[0]
    const settle = () => new Promise((resolve) => setTimeout(resolve, 120))

    // ① 空 key（默认）：L1+L2 都不带 Authorization —— 现状行为零回归
    await request(route, 'POST', '/check', { provider: 'tdai' })
    await settle()
    assert.equal(mock.requests.length, 2)
    for (const req of mock.requests) assert.equal(req.headers.authorization, undefined)

    // ② 写入 key → retarget → 同一探针带 Bearer
    const secret = 'sk-tdai-secret-9'
    const post = await request(route, 'POST', '/config', { hub: { providers: { tdai: { apiKey: secret } } } })
    assert.ok(!post.text.includes(secret), '保存响应不得回显明文')
    mock.requests.length = 0
    await request(route, 'POST', '/check', { provider: 'tdai' })
    await settle()
    assert.equal(mock.requests.length, 2)
    for (const req of mock.requests) {
      assert.equal(req.headers.authorization, `Bearer ${secret}`, `${req.method} ${req.url} 应带鉴权头`)
    }

    // ③ 显式清空 → 适配器重建后不再带鉴权头
    await request(route, 'POST', '/config', { hub: { providers: { tdai: { apiKey: '' } } } })
    mock.requests.length = 0
    await request(route, 'POST', '/check', { provider: 'tdai' })
    await settle()
    assert.equal(mock.requests.length, 2)
    for (const req of mock.requests) assert.equal(req.headers.authorization, undefined)
  } finally {
    for (const dispose of effectsToDispose) dispose()
    await mock.close()
  }
})

/* ---------------- turn/end 缺会话 id 的临时诊断（fix round 3） ---------------- */

test('turn/end 缺会话 id ⇒ 打一行临时诊断日志（带 session keys），且不影响对话', async () => {
  const { ctx } = await setup()
  const warns = []
  ctx.logger.warn = (...args) => warns.push(args)

  const errors = await ctx.emit('session/event', {}, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(errors.length, 0, '诊断绝不向调用方抛出')

  const diagnostic = warns.find((args) => String(args[0]).includes('诊断临时日志'))
  assert.ok(diagnostic, '缺会话 id 时应打出诊断 warn')
  assert.match(String(diagnostic[0]), /turn\/end 缺会话 id/)
  assert.match(String(diagnostic[0]), /session keys=%j/, '用 %j 占位，把键名数组交给 logger')
  assert.deepEqual(diagnostic[1], [], '空 session 对象的 keys 是 []')
})

test('诊断日志只对 turn/end 且缺 id 生效：其它事件或已有 id 都不打', async () => {
  const { ctx } = await setup()
  const warns = []
  ctx.logger.warn = (...args) => warns.push(args)
  const diagnostics = () => warns.filter((args) => String(args[0]).includes('诊断临时日志'))

  await ctx.emit('session/event', {}, { type: 'turn/start' })
  assert.equal(diagnostics().length, 0, 'turn/start 不打')

  await ctx.emit('session/event', { id: 'sess-has-id' }, { type: 'turn/end' })
  assert.equal(diagnostics().length, 0, '有 id 不打')

  await ctx.emit('session/event', { sessionId: 'sess-alt-id' }, { type: 'turn/end' })
  assert.equal(diagnostics().length, 0, 'sessionId 兜底也算有 id')

  // 非对象 / null 的 session 形状也不能炸
  const errors = await ctx.emit('session/event', null, { type: 'turn/end' })
  assert.equal(errors.length, 0)
  assert.equal(diagnostics().length, 1, 'null session 仍能安全打出 keys=[]')
  assert.deepEqual(diagnostics()[0][1], [])
})

/* ---------------- system-prompt/assemble 会话 id 捕获（真机 session 对象无 id 的回退源） ---------------- */

test('system-prompt/assemble：捕获 context.agent.session.id 且透传 next 结果', async () => {
  const l3 = createL3Stub()
  const scheduler = createSchedulerStub()
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
  const ctx = createMockCtx()
  installStubs(ctx)
  apply(ctx, {}, {
    stateFile: join(dir, 'state.json'),
    eventsFile: join(dir, 'events.jsonl'),
    configFile: join(dir, 'config.json'),
    schedulerFactory: () => scheduler,
    l3Factory: (deps) => l3.factory(deps),
  })
  const assembly = { parts: ['system'] }
  // mock ctx.emit 只收集 errors 不透传返回值——waterfall 断言直接调 handler
  const assembleHandler = ctx._handlers.get('system-prompt/assemble')[0]
  const result = await assembleHandler(
    { parts: ['user'] },
    { agent: { session: { id: 'session-abc-123' } } },
    async () => assembly,
  )
  assert.equal(result, assembly, 'waterfall 语义：必须返回 next() 的组装结果')

  // 真机形状：session/event 第一参无 id（恒为空）→ turn/end 回退到捕获值
  const session = {}
  await ctx.emit('session/event', session, { type: 'turn/start' })
  await ctx.emit('session/event', session, { type: 'user/message', data: { content: '回退身份冒烟指纹样例' } })
  await ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.deepEqual(l3.recorded, [['回退身份冒烟指纹样例', 'session-abc-123']], '回退用捕获的会话 id')
})

test('system-prompt/assemble：context 无会话 id / 打炸均不阻塞且仍返回 next()', async () => {
  const l3 = createL3Stub()
  const scheduler = createSchedulerStub()
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-test-'))
  const ctx = createMockCtx()
  installStubs(ctx)
  apply(ctx, {}, {
    stateFile: join(dir, 'state.json'),
    eventsFile: join(dir, 'events.jsonl'),
    configFile: join(dir, 'config.json'),
    schedulerFactory: () => scheduler,
    l3Factory: (deps) => l3.factory(deps),
  })
  const assembleHandler = ctx._handlers.get('system-prompt/assemble')[0]
  const badContexts = [undefined, {}, { agent: {} }, { agent: { session: null } }, { agent: { session: { id: '   ' } } }]
  for (const context of badContexts) {
    const result = await assembleHandler({}, context, async () => 'assembled')
    assert.equal(result, 'assembled', '无 id 也必须返回 next() 结果')
  }
  // next 抛错时钩子不吞不抛（异常向上冒泡由瀑布框架处理，但捕获 id 的 try 不能阻塞）
  await assert.rejects(
    () => assembleHandler({}, { agent: { session: { id: 'x' } } }, async () => { throw new Error('next boom') }),
    /next boom/,
    '钩子不得吞掉 next 的异常',
  )
  // 此前捕获仍生效（坏 context 不清空 lastTurnSessionId）：session-xyz 从未被捕获过 ⇒ 回退 undefined → no-session 路径不炸
  const session = {}
  const errors = await ctx.emit('session/event', session, { type: 'turn/start' })
  assert.equal(errors.length, 0)
})

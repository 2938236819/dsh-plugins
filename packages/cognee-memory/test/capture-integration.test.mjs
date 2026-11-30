/**
 * Task 2 集成测试：index.js apply 的行为级验证（captureRetry 三态 + 队列接线）。
 *
 * mock ctx 参照 memory-hub test/index-hooks.test.mjs 的做法，但 cognee-memory 的
 * apply 依赖不同：inject ['tools','webServer']，需构造这两个服务的桩；
 * baseUrl 指向 mock HTTP server（node:http 临时端口，非真 Cognee）。
 *
 * ① captureRetry=false → turn/end 走旧直写，queue 文件不产生
 * ② captureRetry=true + 服务拒网（HTTP 500）→ remember 返回「已排队待补写」且 WAL 存在
 * ③ 服务恢复 → POST /flush 后 WAL 清空
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { startMockServer } from './helpers/mock-server.mjs'

/* ---------------- mock ctx（on / effect / inject） ---------------- */

function createMockCtx() {
  const handlers = new Map()
  const effects = []
  const services = {}
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, [])
      handlers.get(type).push(fn)
    },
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
      for (const fn of list) await fn(...args)
    },
    _effects: effects,
  }
  return ctx
}

function installStubs(ctx) {
  const tools = []
  const routes = []
  ctx.provide('tools', { register: (definition) => tools.push(definition) })
  ctx.provide('webServer', {
    register: (spec) => routes.push(spec),
  })
  return { tools, routes }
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
    body: '',
    setHeader() {},
    end(b) {
      this.body += typeof b === 'string' ? b : String(b ?? '')
    },
  }
}

async function request(route, method, path, bodyObj) {
  const res = mockRes()
  await route.handler(mockReq(method, route.path + path, bodyObj), res)
  return { status: res.statusCode, json: () => JSON.parse(res.body) }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

/** 起一个接线好的环境：mock Cognee + 临时 WAL。mode: 'ok' | 'reject' | 'throw' */
async function setup({ captureRetry = true, mode = 'ok', settingsFileSeed = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cognee-int-test-'))
  const queueFile = join(dir, 'cognee.jsonl')
  const settingsFile = join(dir, 'cognee-memory.json')
  if (settingsFileSeed !== null) {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(settingsFile, JSON.stringify(settingsFileSeed), 'utf8')
  }
  let rejectMode = mode
  const server = await startMockServer(async (req, res, helpers) => {
    if (req.url.startsWith('/api/v1/add')) {
      if (rejectMode === 'reject') return helpers.sendJson(res, 503, { detail: 'service unavailable' })
      if (rejectMode === 'throw') return req.socket.destroy()
      return helpers.sendJson(res, 200, { ok: true })
    }
    if (req.url.startsWith('/api/v1/cognify')) return helpers.sendJson(res, 200, {})
    if (req.url.startsWith('/api/v1/search')) return helpers.sendJson(res, 200, [])
    helpers.sendJson(res, 404, {})
  })
  const prevKey = process.env.COGNEE_API_KEY
  process.env.COGNEE_API_KEY = 'test-key-abcdef123456'
  const ctx = createMockCtx()
  const { tools, routes } = installStubs(ctx)
  apply(ctx, {
    baseUrl: server.url,
    captureRetry,
    queueFile,
    settingsFile,
    minCaptureChars: 10,
    autoCognify: false, // 测试里不让它后台补 cognify
  })
  const restoreKey = () => {
    if (prevKey === undefined) delete process.env.COGNEE_API_KEY
    else process.env.COGNEE_API_KEY = prevKey
  }
  return {
    ctx,
    tools,
    route: routes[0],
    server,
    queueFile,
    settingsFile,
    dir,
    setMode: (m) => {
      rejectMode = m
    },
    cleanup: async () => {
      for (const dispose of ctx._effects) dispose() // 含 queue.dispose：清退避定时器
      restoreKey()
      await server.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

/** 模拟一轮对话走到 turn/end。 */
async function emitTurn(ctx) {
  const session = {}
  await ctx.emit('session/event', session, { type: 'turn/start' })
  await ctx.emit('session/event', session, {
    type: 'user/message',
    data: { content: '帮我记住这是一轮用来测试自动捕获的对话内容，长度必须超过阈值' },
  })
  await ctx.emit('session/event', session, {
    type: 'assistant/message',
    data: { content: '好的，这轮对话会作为助手消息被合并捕获进数据集。' },
  })
  await ctx.emit('session/event', session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
}

async function readWal(queueFile) {
  try {
    const raw = await readFile(queueFile, 'utf8')
    return raw.split('\n').filter((l) => l.trim())
  } catch {
    return []
  }
}

function rememberTool(tools) {
  return tools.find((t) => t.name === 'cognee_remember')
}

/* ---------------- ① captureRetry=false 旧直写 ---------------- */

test('① captureRetry=false：turn/end 走旧直写，queue 文件不产生', async (t) => {
  const env = await setup({ captureRetry: false })
  try {
    await emitTurn(env.ctx)
    for (let i = 0; i < 30 && env.server.requests.length === 0; i++) await tick()
    const adds = env.server.requests.filter((r) => r.url.startsWith('/api/v1/add'))
    assert.equal(adds.length, 1, '自动捕获应直接 add 一次')
    assert.deepEqual(await readWal(env.queueFile), [], '不应产生 WAL 文件')

    // remember 工具同样保持旧文案（服务可用 → 直接写入）
    const tool = rememberTool(env.tools)
    const output = await tool.execute({ text: '旧路径直写的一条记忆' })
    assert.ok(output.includes('已写入 Cognee 数据集'), output)
  } finally {
    await env.cleanup()
  }
})

/* ---------------- ② captureRetry=true 拒网 → queued ---------------- */

test('② captureRetry=true + 服务拒网：remember 返回已排队且 WAL 存在', async (t) => {
  const env = await setup({ captureRetry: true, mode: 'reject' })
  try {
    const tool = rememberTool(env.tools)
    const output = await tool.execute({ text: '拒网期间要排队的一条记忆' })
    assert.ok(output.includes('已排队待补写'), output)
    assert.ok(output.includes('当前队列 1 条'), output)
    const wal = await readWal(env.queueFile)
    assert.equal(wal.length, 1, 'WAL 应有一条待补写')
    assert.ok(wal[0].includes('拒网期间要排队的一条记忆'))

    // GET /queue 路由
    const res = await request(env.route, 'GET', '/queue')
    assert.equal(res.status, 200)
    assert.equal(res.json().size, 1)
    assert.ok(res.json().lastError, '应记录最近错误')

    // state() payload 增 queue
    const state = await request(env.route, 'GET', '/state')
    assert.deepEqual(state.json().queue, { size: 1, lastError: state.json().queue.lastError })
    assert.ok(state.json().queue.lastError)

    // 自动捕获在拒网下也不丢：turn/end → WAL 两条
    await emitTurn(env.ctx)
    for (let i = 0; i < 30 && (await readWal(env.queueFile)).length < 2; i++) await tick()
    assert.equal((await readWal(env.queueFile)).length, 2, '自动捕获失败应进 WAL')
  } finally {
    await env.cleanup()
  }
})

/* ---------------- ③ 服务恢复 → flush 清空 ---------------- */

test('③ 服务恢复：POST /flush 后 WAL 清空', async (t) => {
  const env = await setup({ captureRetry: true, mode: 'reject' })
  try {
    const tool = rememberTool(env.tools)
    await tool.execute({ text: '等恢复后补写的一条记忆' })
    assert.equal((await readWal(env.queueFile)).length, 1)

    env.setMode('ok') // 服务恢复
    const res = await request(env.route, 'POST', '/flush', {})
    assert.equal(res.status, 200)
    assert.equal(res.json().flushed, 0, 'flush 后剩余 0 条')
    assert.deepEqual(await readWal(env.queueFile), [], 'WAL 清空')
    assert.deepEqual(env.server.requests.filter((r) => r.url.startsWith('/api/v1/add')).length, 2, '首试失败 + flush 补写成功')

    // 队列空后错误清零
    const state = await request(env.route, 'GET', '/state')
    assert.equal(state.json().queue.size, 0)
    assert.equal(state.json().queue.lastError, null, '补写成功后 lastError 清零')
  } finally {
    await env.cleanup()
  }
})

/* ---------------- ④ 设置页保存保留未知键（读-改-写，fix wave） ---------------- */

test('④ POST /config 读-改-写：归一化已知键，但保留文件里的未知键（hub 写入不被清掉）', async (t) => {
  const env = await setup({
    captureRetry: true,
    mode: 'ok',
    settingsFileSeed: { customFutureKey: 'keep-me', baseUrl: 'http://old' },
  })
  try {
    const res = await request(env.route, 'POST', '/config', { baseUrl: 'http://new.example.com:9000' })
    assert.equal(res.status, 200)

    const { readFile } = await import('node:fs/promises')
    const saved = JSON.parse(await readFile(env.settingsFile, 'utf8'))
    assert.equal(saved.customFutureKey, 'keep-me', '未知键必须原样保留（整文件归一化覆写会清掉 hub 写入的自定义键）')
    assert.equal(saved.baseUrl, 'http://new.example.com:9000', '已知键正常更新')
    assert.equal(typeof saved.topK, 'number', '归一化键集照常收敛')
  } finally {
    await env.cleanup()
  }
})

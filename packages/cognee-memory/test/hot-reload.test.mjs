/**
 * Task M2-b 单测：cognee-memory 配置热重载。
 *
 * 剧本：
 *   ① 改 settings 文件内容 → 防抖后 settings.baseUrl 更新且 client 重建
 *   ② 写相同内容 → 不重载（client 重建计数不变）
 *   ③ apiKey 文件变化 → invalidateApiKey 生效（下次 resolveApiKey 重读文件）
 *   ④ dispose 后改文件不再触发
 *
 * 文件路径经 apply config 的 settingsFile / credentialFile 注入临时目录；
 * 防抖经 hotReloadDebounceMs 注入短延迟（真 setTimeout，10ms）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply, normalizeSettings, createCogneeClient } from '../index.js'

function createMockCtx() {
  const handlers = new Map()
  const effects = []
  const registeredTools = []
  const registeredRoutes = []
  const services = { tools: { register(d) { registeredTools.push(d) } }, webServer: { register(s) { registeredRoutes.push(s) } } }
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
      fn({ get: (name) => (names.includes(name) ? services[name] : undefined), effect: (f) => ctx.effect(f) })
    },
    provide(name, service) { services[name] = service },
    async emit(type, ...args) {
      const list = handlers.get(type) ?? []
      const errors = []
      for (const fn of list) {
        try { await fn(...args) } catch (error) { errors.push(error) }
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

/** 起一个接线好的 cognee-memory 环境（临时文件路径注入）。 */
async function setup({ settings = {}, debounceMs = 10 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cognee-hot-reload-test-'))
  const settingsFile = join(dir, 'cognee-memory.json')
  const credentialFile = join(dir, 'cognee-api-key')
  // 预置文件（对齐真实部署：~/.dsh 下文件已存在），watch 才能直接挂在文件上。
  if (Object.keys(settings).length > 0) {
    await writeFile(settingsFile, JSON.stringify(settings), 'utf8')
  }
  const ctx = createMockCtx()
  const current = { settings: null, client: null }

  apply(ctx, {
    ...settings,
    settingsFile,
    credentialFile,
    hotReloadDebounceMs: debounceMs,
    // 探针注入：捕获每次 client 重建与 settings 替换
    onSettingsApplied: (s, c) => { current.settings = s; current.client = c },
  })
  return { ctx, dir, settingsFile, credentialFile, current }
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('① 改 settings 文件 → 防抖后 baseUrl 更新且 client 重建', async () => {
  const { ctx, settingsFile, current, dir } = await setup({
    settings: { baseUrl: 'http://localhost:8000' },
  })
  try {
    await tick(50) // 等初始 stored 读取完成
    const firstClient = current.client
    assert.ok(firstClient)

    await writeFile(settingsFile, JSON.stringify({ baseUrl: 'http://127.0.0.1:9999' }), 'utf8')
    await tick(150) // > 防抖 10ms

    assert.equal(current.settings.baseUrl, 'http://127.0.0.1:9999')
    assert.notEqual(current.client, firstClient, 'client 应重建')
  } finally {
    for (const dispose of ctx._effects) dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('② 写相同内容 → 不重载（client 引用不变）', async () => {
  const { ctx, settingsFile, current, dir } = await setup({
    settings: { baseUrl: 'http://localhost:8000' },
  })
  try {
    await tick(50)
    const firstClient = current.client
    await writeFile(settingsFile, JSON.stringify({ baseUrl: 'http://localhost:8000' }), 'utf8')
    await tick(150)
    assert.equal(current.client, firstClient, '内容 hash 未变应 no-op')
  } finally {
    for (const dispose of ctx._effects) dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('③ apiKey 文件变化 → invalidateApiKey 生效，resolveApiKey 重读新值', async () => {
  const { ctx, credentialFile, current, dir } = await setup({
    settings: { baseUrl: 'http://localhost:8000' },
  })
  try {
    await tick(50)
    await writeFile(credentialFile, 'sk-old-key-000', 'utf8')
    await tick(50) // 等首次创建触发的防抖 reload 跑完（cachedKey 此时仍空）
    assert.equal(await current.client.resolveApiKey(), 'sk-old-key-000')

    await writeFile(credentialFile, 'sk-new-key-999', 'utf8')
    await tick(150) // > 防抖

    // 缓存已失效：resolveApiKey 重读文件拿新值（client 未重建也生效）
    assert.equal(await current.client.resolveApiKey(), 'sk-new-key-999')
  } finally {
    for (const dispose of ctx._effects) dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('④ dispose 后改文件不再触发重载', async () => {
  const { ctx, settingsFile, current, dir } = await setup({
    settings: { baseUrl: 'http://localhost:8000' },
  })
  try {
    await tick(50)
    const firstClient = current.client
    for (const dispose of ctx._effects) dispose()
    await writeFile(settingsFile, JSON.stringify({ baseUrl: 'http://after-dispose:1' }), 'utf8')
    await tick(200)
    assert.equal(current.client, firstClient, 'dispose 后不再重载')
  } finally {
    for (const dispose of ctx._effects) dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑤ 启动异步加载与 watch reload 竞态：apply(内容A) → 立即改写 B → 最终为 B 不回退', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cognee-race-test-'))
  const settingsFile = join(dir, 'cognee-memory.json')
  const credentialFile = join(dir, 'cognee-api-key')
  let ctx = null
  try {
    // 预置内容 A，让启动异步加载（readSettingsFile）读到的 stored = A
    await writeFile(settingsFile, JSON.stringify({ baseUrl: 'http://race-a:1' }), 'utf8')
    ctx = createMockCtx()
    const current = { settings: null, client: null }
    apply(ctx, {
      settingsFile,
      credentialFile,
      hotReloadDebounceMs: 10,
      onSettingsApplied: (s, c) => { current.settings = s; current.client = c },
    })
    // apply 返回后立即改写为 B（可能早于/晚于启动异步读取落地，覆盖两种交错）
    await writeFile(settingsFile, JSON.stringify({ baseUrl: 'http://race-b:2' }), 'utf8')
    await tick(300) // 等防抖 + 启动异步加载都落地
    assert.equal(current.settings.baseUrl, 'http://race-b:2', '最终不得被 stale stored 回退成 A')
  } finally {
    if (ctx) for (const dispose of ctx._effects) dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

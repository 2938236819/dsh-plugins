/**
 * Task 2 判定表钉死测试：cognee / tdai 适配器 L1+L2 探针。
 * 每个用例对应 brief 判定表一行。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROBE_TIMEOUTS,
  createCogneeAdapter,
  createTdaiAdapter,
  readCogneeConnection,
} from '../adapters.js'
import { startMockServer, getClosedPort, delay } from './helpers/mock-server.mjs'

const ENV_NAME = 'MEMORY_HUB_TEST_COGNEE_KEY'

async function withTmpFiles(run) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-t2-'))
  try {
    return await run({
      dir,
      settingsFile: join(dir, 'cognee-memory.json'),
      credentialFile: join(dir, 'cognee-api-key'),
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function baseOpts(extra = {}) {
  return {
    baseUrl: undefined,
    apiKeyEnv: ENV_NAME,
    ...extra,
  }
}

delete process.env[ENV_NAME]

/* ================= PROBE_TIMEOUTS ================= */

test('PROBE_TIMEOUTS = { light: 3000, medium: 10000 }', () => {
  assert.deepEqual(PROBE_TIMEOUTS, { light: 3000, medium: 10000 })
})

/* ================= cognee probeLight ================= */

test('cognee L1: health 200 → ok', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { status: 'ok' }))
  try {
    const adapter = createCogneeAdapter(baseOpts({ baseUrl: srv.url }))
    const r = await adapter.probeLight()
    assert.equal(r.code, 'ok')
    assert.equal(r.ok, true)
    assert.equal(r.layer, 'L1')
    assert.equal(typeof r.latencyMs, 'number')
    assert.equal(typeof r.detail, 'string')
    assert.equal(srv.requests[0].method, 'GET')
    assert.equal(srv.requests[0].url, '/health')
  } finally {
    await srv.close()
  }
})

test('cognee L1: 401 → auth', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 401, { detail: 'unauthorized' }))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).probeLight()
    assert.equal(r.code, 'auth')
    assert.equal(r.ok, false)
    assert.equal(r.layer, 'L1')
  } finally {
    await srv.close()
  }
})

test('cognee L1: 403 → auth', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 403, {}))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).probeLight()
    assert.equal(r.code, 'auth')
  } finally {
    await srv.close()
  }
})

test('cognee L1: 500 → server', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 500, { detail: 'boom' }))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).probeLight()
    assert.equal(r.code, 'server')
    assert.equal(r.ok, false)
  } finally {
    await srv.close()
  }
})

test('cognee L1: 拒连 → unreachable', async () => {
  const port = await getClosedPort()
  const r = await createCogneeAdapter(baseOpts({ baseUrl: `http://127.0.0.1:${port}` })).probeLight()
  assert.equal(r.code, 'unreachable')
  assert.equal(r.ok, false)
  assert.equal(r.layer, 'L1')
})

test('cognee L1: 服务端不响应 + abort → timeout', async () => {
  const srv = await startMockServer(async (req, res, h) => {
    await h.delay(2000)
    res.end()
  })
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url, lightTimeoutMs: 120 })).probeLight()
    assert.equal(r.code, 'timeout')
    assert.equal(r.ok, false)
    assert.ok(r.latencyMs < 2000)
  } finally {
    await srv.close()
  }
})

/* ================= cognee probeMedium ================= */

test('cognee L2: search 200 → ok，请求体与 x-api-key 头照判定表', async () => {
  await withTmpFiles(async ({ settingsFile, credentialFile }) => {
    await writeFile(settingsFile, JSON.stringify({ baseUrl: '', datasetName: 'dsh' }))
    await writeFile(credentialFile, 'file-key-123')
    const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, []))
    try {
      const adapter = createCogneeAdapter(baseOpts({
        settingsFile,
        credentialFile,
        baseUrl: srv.url,
      }))
      const r = await adapter.probeMedium()
      assert.equal(r.code, 'ok')
      assert.equal(r.ok, true)
      assert.equal(r.layer, 'L2')
      const req0 = srv.requests[0]
      assert.equal(req0.method, 'POST')
      assert.equal(req0.url, '/api/v1/search')
      assert.equal(req0.headers['x-api-key'], 'file-key-123')
      assert.equal(req0.headers.authorization, undefined)
      const body = JSON.parse(req0.body)
      assert.deepEqual(body, {
        query: 'memory-hub ping',
        searchType: 'CHUNKS',
        datasets: ['dsh'],
        onlyContext: true,
        topK: 1,
      })
    } finally {
      await srv.close()
    }
  })
})

test('cognee L2: 404 detail 含 NoDataError → ok (no-data)', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 404, { detail: 'NoDataError: no memory found' }))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).probeMedium()
    assert.equal(r.code, 'no-data')
    assert.equal(r.ok, true)
    assert.equal(r.layer, 'L2')
  } finally {
    await srv.close()
  }
})

test('cognee L2: 404 detail 含 No searchable memory → ok (no-data)', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 404, { detail: 'No searchable memory in dataset' }))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).probeMedium()
    assert.equal(r.code, 'no-data')
    assert.equal(r.ok, true)
  } finally {
    await srv.close()
  }
})

test('cognee L2: 404 但 detail 不含空库标记 → server', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 404, { detail: 'route missing' }))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).probeMedium()
    assert.equal(r.code, 'server')
    assert.equal(r.ok, false)
  } finally {
    await srv.close()
  }
})

test('cognee L2: 401 → 清凭据缓存重读文件重试一次成功 → ok', async () => {
  await withTmpFiles(async ({ settingsFile, credentialFile }) => {
    await writeFile(credentialFile, 'new-key-456')
    const srv = await startMockServer((req, res, h) => {
      if (req.headers['x-api-key'] === 'new-key-456') return h.sendJson(res, 200, [])
      h.sendJson(res, 401, { detail: 'expired' })
    })
    try {
      const adapter = createCogneeAdapter(baseOpts({
        baseUrl: srv.url,
        settingsFile,
        credentialFile,
        apiKey: 'stale-key-111', // 注入的旧 key 优先 → 第一次 401
      }))
      const r = await adapter.probeMedium()
      assert.equal(r.code, 'ok')
      assert.equal(r.ok, true)
      assert.equal(srv.requests.length, 2, '应恰好重试一次')
      assert.equal(srv.requests[0].headers['x-api-key'], 'stale-key-111')
      assert.equal(srv.requests[1].headers['x-api-key'], 'new-key-456')
    } finally {
      await srv.close()
    }
  })
})

test('cognee L2: 401 重试后仍 401 → auth', async () => {
  await withTmpFiles(async ({ settingsFile, credentialFile }) => {
    await writeFile(credentialFile, 'still-bad')
    const srv = await startMockServer((req, res, h) => h.sendJson(res, 401, { detail: 'nope' }))
    try {
      const adapter = createCogneeAdapter(baseOpts({
        baseUrl: srv.url,
        settingsFile,
        credentialFile,
        apiKey: 'bad-inject',
      }))
      const r = await adapter.probeMedium()
      assert.equal(r.code, 'auth')
      assert.equal(r.ok, false)
      assert.equal(srv.requests.length, 2, '只重试一次')
    } finally {
      await srv.close()
    }
  })
})

test('cognee L2: 拒连 → unreachable；慢响应 abort → timeout', async () => {
  const port = await getClosedPort()
  const r1 = await createCogneeAdapter(baseOpts({ baseUrl: `http://127.0.0.1:${port}` })).probeMedium()
  assert.equal(r1.code, 'unreachable')
  assert.equal(r1.layer, 'L2')

  const srv = await startMockServer(async (req, res, h) => {
    await h.delay(2000)
    res.end()
  })
  try {
    const r2 = await createCogneeAdapter(baseOpts({ baseUrl: srv.url, mediumTimeoutMs: 120 })).probeMedium()
    assert.equal(r2.code, 'timeout')
  } finally {
    await srv.close()
  }
})

/* ================= readCogneeConnection ================= */

test('readCogneeConnection: settingsFile 坏 JSON → 回默认值，不抛出', async () => {
  await withTmpFiles(async ({ settingsFile, credentialFile }) => {
    await writeFile(settingsFile, '{ half-written...')
    const conn = await readCogneeConnection(baseOpts({ settingsFile, credentialFile }))
    assert.equal(conn.baseUrl, 'http://localhost:8000')
    assert.equal(conn.datasetName, 'dsh')
    assert.equal(conn.apiKey, '')
  })
})

test('readCogneeConnection: apiKey 优先级 opts.apiKey > env > 凭据文件', async () => {
  await withTmpFiles(async ({ settingsFile, credentialFile }) => {
    await writeFile(settingsFile, JSON.stringify({ baseUrl: 'http://127.0.0.1:9000', datasetName: 'ds-x' }))
    await writeFile(credentialFile, 'file-key')
    const opts = baseOpts({ settingsFile, credentialFile })

    process.env[ENV_NAME] = 'env-key'
    const fromEnv = await readCogneeConnection(opts)
    assert.equal(fromEnv.apiKey, 'env-key')
    assert.equal(fromEnv.baseUrl, 'http://127.0.0.1:9000')
    assert.equal(fromEnv.datasetName, 'ds-x')

    const fromOpts = await readCogneeConnection({ ...opts, apiKey: 'opts-key' })
    assert.equal(fromOpts.apiKey, 'opts-key')

    delete process.env[ENV_NAME]
    const fromFile = await readCogneeConnection(opts)
    assert.equal(fromFile.apiKey, 'file-key')
  })
})

/* ================= tdai 探针 ================= */

function tdaiOpts(baseUrl, extra = {}) {
  return { baseUrl, serviceId: 'svc-a', conversationId: 'conv-9', ...extra }
}

test('tdai L2: 信封 code===0 → ok，头与 body 照判定表（string conversationId 兼容）', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { code: 0, message: 'ok', data: {} }))
  try {
    const adapter = createTdaiAdapter(tdaiOpts(srv.url))
    const r = await adapter.probeMedium()
    assert.equal(r.code, 'ok')
    assert.equal(r.ok, true)
    assert.equal(r.layer, 'L2')
    const req0 = srv.requests[0]
    assert.equal(req0.method, 'POST')
    assert.equal(req0.url, '/memory-bridge/v3/atomic/search')
    assert.equal(req0.headers['x-tdai-service-id'], 'svc-a')
    assert.equal(req0.headers['x-conversation-id'], 'conv-9')
    assert.deepEqual(JSON.parse(req0.body), { query: 'cognee', limit: 1 })
  } finally {
    await srv.close()
  }
})

test('tdai L1: GET {baseUrl}/health（免身份端点），2xx=ok', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { ok: true }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).probeLight()
    assert.equal(r.code, 'ok')
    assert.equal(r.ok, true)
    assert.equal(r.layer, 'L1')
    const req0 = srv.requests[0]
    assert.equal(req0.method, 'GET')
    assert.equal(req0.url, '/health')
  } finally {
    await srv.close()
  }
})

test('tdai L1: health 非 2xx → server', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 503, { ok: false }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).probeLight()
    assert.equal(r.code, 'server')
    assert.equal(r.ok, false)
  } finally {
    await srv.close()
  }
})

test('tdai L2: getter 返回 null → no-session，不发任何请求', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { code: 0, data: {} }))
  try {
    let id = null
    const adapter = createTdaiAdapter(tdaiOpts(srv.url, { conversationId: () => id }))
    const r = await adapter.probeMedium()
    assert.equal(r.code, 'no-session')
    assert.equal(r.ok, false)
    assert.equal(r.layer, 'L2')
    assert.ok(r.detail.includes('暂无活跃会话身份'))
    assert.equal(srv.requests.length, 0, 'no-session 不得发请求')
    // 身份出现后同实例恢复发请求
    id = 'conv-live'
    const r2 = await adapter.probeMedium()
    assert.equal(r2.code, 'ok')
    assert.equal(srv.requests[0].headers['x-conversation-id'], 'conv-live')
  } finally {
    await srv.close()
  }
})

test('tdai L2: getter 空串/空白 → 同样 no-session', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { code: 0, data: {} }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url, { conversationId: () => '   ' })).probeMedium()
    assert.equal(r.code, 'no-session')
    assert.equal(srv.requests.length, 0)
  } finally {
    await srv.close()
  }
})

test('tdai L2: code!==0 → server(detail=message)', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { code: 5, message: 'bridge busy' }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).probeMedium()
    assert.equal(r.code, 'server')
    assert.equal(r.ok, false)
    assert.ok(r.detail.includes('bridge busy'))
  } finally {
    await srv.close()
  }
})

test('tdai: 拒连 → unreachable', async () => {
  const port = await getClosedPort()
  const r = await createTdaiAdapter(tdaiOpts(`http://127.0.0.1:${port}`)).probeLight()
  assert.equal(r.code, 'unreachable')
  assert.equal(r.layer, 'L1')
})

test('tdai: 慢响应 abort → timeout（light/medium 各自超时受控）', async () => {
  const srv = await startMockServer(async (req, res, h) => {
    await h.delay(2000)
    res.end()
  })
  try {
    const light = await createTdaiAdapter(tdaiOpts(srv.url, { lightTimeoutMs: 120 })).probeLight()
    assert.equal(light.code, 'timeout')
    assert.ok(light.latencyMs < 2000)

    const medium = await createTdaiAdapter(tdaiOpts(srv.url, { mediumTimeoutMs: 150 })).probeMedium()
    assert.equal(medium.code, 'timeout')
    assert.equal(medium.layer, 'L2')
  } finally {
    await srv.close()
  }
})

/* ================= 其它健壮性 ================= */

test('探针整体不抛出：HTTP 200 但坏 JSON → server 分类', async () => {
  const srv = await startMockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{broken')
  })
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).probeMedium()
    assert.equal(r.code, 'server')
    assert.equal(r.ok, false)
  } finally {
    await srv.close()
  }
})

/* ================= verifyLastWrite（M3-a L3 回读） ================= */

test('cognee L3: 命中任一片段（normalize 后 includes 指纹）⇒ confirmed，body 照判定表', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 200, [{ text: '前面有些别的内容 ' }, { text: 'HELLO   WORLD 记忆片段' }]))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).verifyLastWrite('hello world')
    assert.equal(r.layer, 'L3')
    assert.equal(r.code, 'confirmed')
    assert.equal(r.ok, true)
    const req0 = srv.requests[0]
    assert.equal(req0.method, 'POST')
    assert.equal(req0.url, '/api/v1/search')
    const body = JSON.parse(req0.body)
    assert.deepEqual(body, {
      query: 'hello world',
      searchType: 'CHUNKS',
      datasets: ['dsh'],
      onlyContext: true,
      topK: 3,
    })
  } finally {
    await srv.close()
  }
})

test('cognee L3: 200 但无命中 ⇒ miss；200 空数组 ⇒ miss', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, [{ text: '完全无关的内容片段' }]))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).verifyLastWrite('hello world 指纹')
    assert.equal(r.code, 'miss')
    assert.equal(r.ok, false)
    assert.equal(r.layer, 'L3')
  } finally {
    await srv.close()
  }
  const srv2 = await startMockServer((req, res, h) => h.sendJson(res, 200, []))
  try {
    const r2 = await createCogneeAdapter(baseOpts({ baseUrl: srv2.url })).verifyLastWrite('hello world 指纹')
    assert.equal(r2.code, 'miss')
  } finally {
    await srv2.close()
  }
})

test('cognee L3: 404 NoDataError（空库查无此物）⇒ miss 而非 server', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 404, { detail: 'NoDataError: no memory found' }))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).verifyLastWrite('hello world 指纹')
    assert.equal(r.code, 'miss')
    assert.equal(r.ok, false)
    assert.equal(r.layer, 'L3')
  } finally {
    await srv.close()
  }
})

test('cognee L3: 404 非 NoDataError / 500 ⇒ server（非匹配失败）', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 404, { detail: 'route missing' }))
  try {
    const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url })).verifyLastWrite('hello world 指纹')
    assert.equal(r.code, 'server')
  } finally {
    await srv.close()
  }
})

test('cognee L3: 401 重读凭据重试一次后命中 ⇒ confirmed；仍 401 ⇒ auth', async () => {
  await withTmpFiles(async ({ settingsFile, credentialFile }) => {
    await writeFile(credentialFile, 'fresh-key-789')
    const srv = await startMockServer((req, res, h) => {
      if (req.headers['x-api-key'] === 'fresh-key-789') return h.sendJson(res, 200, [{ text: 'hello world 命中' }])
      h.sendJson(res, 401, { detail: 'expired' })
    })
    try {
      const adapter = createCogneeAdapter(baseOpts({ baseUrl: srv.url, settingsFile, credentialFile, apiKey: 'stale-key' }))
      const r = await adapter.verifyLastWrite('hello world')
      assert.equal(r.code, 'confirmed')
      assert.equal(srv.requests.length, 2)
      assert.equal(srv.requests[1].headers['x-api-key'], 'fresh-key-789')
    } finally {
      await srv.close()
    }
  })
  await withTmpFiles(async ({ settingsFile, credentialFile }) => {
    await writeFile(credentialFile, 'still-bad')
    const srv = await startMockServer((req, res, h) => h.sendJson(res, 401, { detail: 'nope' }))
    try {
      const r = await createCogneeAdapter(baseOpts({ baseUrl: srv.url, settingsFile, credentialFile, apiKey: 'bad' })).verifyLastWrite('hello world')
      assert.equal(r.code, 'auth')
      assert.equal(r.ok, false)
    } finally {
      await srv.close()
    }
  })
})

test('cognee L3: 拒连 ⇒ unreachable', async () => {
  const port = await getClosedPort()
  const r = await createCogneeAdapter(baseOpts({ baseUrl: `http://127.0.0.1:${port}` })).verifyLastWrite('hello world 指纹')
  assert.equal(r.code, 'unreachable')
  assert.equal(r.ok, false)
  assert.equal(r.layer, 'L3')
})

test('tdai L3: conversation/search code===0 messages content 命中 ⇒ confirmed，请求形状照判定表', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 200, { code: 0, message: 'ok', data: { messages: [{ role: 'user', content: '记忆里写着 hello world 没错' }] } }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).verifyLastWrite('hello world', 'conv-9')
    assert.equal(r.layer, 'L3')
    assert.equal(r.code, 'confirmed')
    assert.equal(r.ok, true)
    const req0 = srv.requests[0]
    assert.equal(req0.method, 'POST')
    assert.equal(req0.url, '/memory-bridge/v3/conversation/search')
    assert.equal(req0.headers['x-tdai-service-id'], 'svc-a')
    assert.equal(req0.headers['x-conversation-id'], 'conv-9')
    assert.deepEqual(JSON.parse(req0.body), { query: 'hello world', limit: 3 })
  } finally {
    await srv.close()
  }
})

test('tdai L3: 防御提取——元素无 content 字段时 JSON 序列化后 includes 也算命中', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 200, { code: 0, data: { messages: [{ role: 'memo', payload: { text: 'note: hello world end' } }] } }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).verifyLastWrite('hello world', 'conv-9')
    assert.equal(r.code, 'confirmed')
  } finally {
    await srv.close()
  }
})

test('tdai L3: code===0 但 messages 空 / 无命中 ⇒ miss', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { code: 0, data: { messages: [] } }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).verifyLastWrite('hello world', 'conv-9')
    assert.equal(r.code, 'miss')
    assert.equal(r.ok, false)
    assert.equal(r.layer, 'L3')
  } finally {
    await srv.close()
  }
})

test('tdai L3: code!==0 且 detail 含 session not initialized ⇒ no-session（ok:false, layer L3）', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 200, { code: 40901, message: 'session not initialized' }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).verifyLastWrite('hello world', 'conv-9')
    assert.equal(r.code, 'no-session')
    assert.equal(r.ok, false)
    assert.equal(r.layer, 'L3')
  } finally {
    await srv.close()
  }
})

test('tdai L3: code!==0 其它 ⇒ server（proxy 侧错误不算 miss）', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { code: 5, message: 'bridge busy' }))
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).verifyLastWrite('hello world', 'conv-9')
    assert.equal(r.code, 'server')
    assert.equal(r.ok, false)
    assert.ok(r.detail.includes('bridge busy'))
  } finally {
    await srv.close()
  }
})

test('tdai L3: 会话身份为显式参数——缺失/空白 ⇒ no-session 且不发请求（§6.2 修订：取产生指纹的那个会话）', async () => {
  const srv = await startMockServer((req, res, h) => h.sendJson(res, 200, { code: 0, data: {} }))
  try {
    // getter 返回别的会话也不再看——身份只来自调用方第二参
    const adapter = createTdaiAdapter(tdaiOpts(srv.url, { conversationId: () => 'stale-conv' }))
    const r0 = await adapter.verifyLastWrite('hello world')
    assert.equal(r0.code, 'no-session', '未传 conversationId ⇒ no-session')
    assert.equal(r0.ok, false)
    assert.equal(r0.layer, 'L3')
    assert.equal(srv.requests.length, 0, '无身份不发请求')

    const rBlank = await adapter.verifyLastWrite('hello world', '   ')
    assert.equal(rBlank.code, 'no-session', '空白会话身份同样短路')
    assert.equal(srv.requests.length, 0)

    const r2 = await adapter.verifyLastWrite('hello world', 'conv-live')
    assert.equal(r2.code, 'miss', '显式身份正常发请求（code 0 无命中）')
    assert.equal(srv.requests[0].headers['x-conversation-id'], 'conv-live', '头带调用方给的会话身份')
    assert.equal(srv.requests[0].headers['x-conversation-id'], 'conv-live')
  } finally {
    await srv.close()
  }
})

test('tdai L3: 信封无效 ⇒ server；拒连 ⇒ unreachable', async () => {
  const srv = await startMockServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{broken')
  })
  try {
    const r = await createTdaiAdapter(tdaiOpts(srv.url)).verifyLastWrite('hello world', 'conv-9')
    assert.equal(r.code, 'server')
  } finally {
    await srv.close()
  }
  const port = await getClosedPort()
  const r2 = await createTdaiAdapter(tdaiOpts(`http://127.0.0.1:${port}`)).verifyLastWrite('hello world', 'conv-9')
  assert.equal(r2.code, 'unreachable')
})

/* ================= tdai API Key（fix round 2/5） ================= */

test('tdai apiKey：非空 ⇒ L1/L2/L3 三处请求都带 Authorization: Bearer（Bearer 约定）', async () => {
  const srv = await startMockServer((req, res, h) =>
    h.sendJson(res, 200, { code: 0, message: 'ok', data: { messages: [{ role: 'user', content: 'hello world' }] } }))
  try {
    const adapter = createTdaiAdapter(tdaiOpts(srv.url, { apiKey: '  sk-tdai-123456  ' }))
    await adapter.probeLight()
    await adapter.probeMedium()
    await adapter.verifyLastWrite('hello world', 'conv-9')
    assert.equal(srv.requests.length, 3)
    const paths = srv.requests.map((r) => `${r.method} ${r.url}`)
    assert.deepEqual(paths, [
      'GET /health',
      'POST /memory-bridge/v3/atomic/search',
      'POST /memory-bridge/v3/conversation/search',
    ])
    for (const req of srv.requests) {
      assert.equal(req.headers.authorization, 'Bearer sk-tdai-123456', `${req.method} ${req.url} 应带鉴权头（且 key 已 trim）`)
    }
  } finally {
    await srv.close()
  }
})

test('tdai apiKey：未给 / 空串 / 全空白 ⇒ 不带 Authorization 头（零回归）', async () => {
  for (const apiKey of [undefined, '', '   ']) {
    const srv = await startMockServer((req, res, h) =>
      h.sendJson(res, 200, { code: 0, message: 'ok', data: { messages: [{ role: 'user', content: 'hello world' }] } }))
    try {
      const extra = apiKey === undefined ? {} : { apiKey }
      const adapter = createTdaiAdapter(tdaiOpts(srv.url, extra))
      await adapter.probeLight()
      await adapter.probeMedium()
      await adapter.verifyLastWrite('hello world', 'conv-9')
      assert.equal(srv.requests.length, 3)
      for (const req of srv.requests) {
        assert.equal(req.headers.authorization, undefined, `apiKey=${JSON.stringify(apiKey)} 不应发鉴权头`)
      }
    } finally {
      await srv.close()
    }
  }
})

/**
 * 跨任务接缝测试（T4↔T5）：l3.js 回读引擎 ↔ index.js tdai 适配器包装层 ↔ 真实 createTdaiAdapter。
 *
 * 钉死：l3 tracker 调 adapter.verifyLastWrite(fingerprint, sessionId) 时，sessionId 必须一路
 * 透传到 tdai 适配器发出的 HTTP 请求头 x-conversation-id。此前 hub 包装层丢掉了第二参，
 * 生产链路 tdai L3 永远 no-session 短路——全链路 stub 测试对此零覆盖，此文件补上。
 *
 * 全真实件：真实 createL3Tracker + 真实 createTdaiAdapter（baseUrl 指 mock HTTP server）
 * + 真 createHealthState 实例；仅定时器注入手动桩以推进 180s 延迟。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { promisify } from 'node:util'

import { createL3Tracker, fingerprintOf } from '../l3.js'
import { createTdaiAdapter } from '../adapters.js'
import { createHealthState } from '../state.js'

test('接缝：recordTurn 后 180s 定时器触发，tdai 回读请求带 x-conversation-id === sessionId', async () => {
  const seen = { headers: null, body: null, url: null }
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      seen.headers = req.headers
      seen.url = req.url
      try { seen.body = JSON.parse(raw) } catch { seen.body = null }
      // code=0 + 命中消息：让判定走 confirmed，证明完整链路可闭环
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ code: 0, message: 'ok', data: { messages: [{ content: '指纹文本测试用例 abc' }] } }))
    })
  })
  await promisify(server.listen.bind(server))(0, '127.0.0.1')
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  try {
    // 手动定时器：setTimeout 只入队，手动推进（模拟 180s 到期）
    const pending = new Set()
    const timers = {
      setTimeout(fn, ms) { const t = { fn, ms }; pending.add(t); return t },
      clearTimeout(t) { pending.delete(t) },
    }

    const state = createHealthState()
    const tdai = createTdaiAdapter({
      baseUrl,
      serviceId: 'default',
      conversationId: () => null, // getter 只服务 probeMedium；L3 用显式参数
    })
    const tracker = createL3Tracker({
      state,
      adapters: { tdai },
      timers,
      delays: { tdai: 180_000 }, // 真实生产延迟值
      enabledProviders: () => ['tdai'],
    })

    tracker.recordTurn('指纹文本测试用例 abc', 'session-seam-123')
    assert.equal(pending.size, 1, '记录后挂一个 pending 定时器')

    // 推进 180s 定时器并等 HTTP 收敛
    for (const t of [...pending]) { pending.delete(t); t.fn() }
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.equal(seen.url, '/memory-bridge/v3/conversation/search', 'L3 走 conversation/search 端点')
    assert.equal(
      seen.headers['x-conversation-id'],
      'session-seam-123',
      'sessionId 必须透传为 x-conversation-id（此前包装层丢失第二参 → 恒 no-session）',
    )
    assert.equal(seen.headers['x-tdai-service-id'], 'default')
    assert.equal(seen.body?.query, fingerprintOf('指纹文本测试用例 abc'), '请求 query 是归一化指纹')

    const info = state.getStatus().providers.tdai
    assert.equal(info.layers.L3.code, 'confirmed', '端到端命中 ⇒ L3 confirmed')
    assert.equal(info.layers.L3.ok, true)
    assert.equal(info.status, 'healthy')
    tracker.dispose()
  } finally {
    server.close()
  }
})

/**
 * Task M3-a 单测：L3 写入回读引擎（l3.js）。
 * fingerprintOf 纯函数 + tracker 全路径（注入 timers + stub adapters + 真 state 实例）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { fingerprintOf, normalizeText, createL3Tracker } from '../l3.js'
import { createHealthState } from '../state.js'

/* ================= 工具 ================= */

/** 手动定时器：setTimeout 只入队不触发，fireAll() 逐个触发并等微任务收敛。 */
function manualTimers() {
  const pending = new Set()
  const timers = {
    setTimeout(fn, ms) {
      const t = { fn, ms }
      pending.add(t)
      return t
    },
    clearTimeout(t) {
      pending.delete(t)
    },
  }
  return {
    timers,
    get size() {
      return pending.size
    },
    /** 触发最早的一个定时器（重试链分步验证用）。 */
    async fireNext() {
      if (pending.size === 0) return
      const t = [...pending][0]
      pending.delete(t)
      t.fn()
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    async fireAll() {
      while (pending.size > 0) {
        const t = [...pending][0]
        pending.delete(t)
        t.fn()
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    },
  }
}

function confirmed(extra = {}) {
  return { ok: true, code: 'confirmed', layer: 'L3', detail: '命中', latencyMs: 1, ...extra }
}

function miss(extra = {}) {
  return { ok: false, code: 'miss', layer: 'L3', detail: '未命中', latencyMs: 1, ...extra }
}

/* ================= fingerprintOf 纯函数 ================= */

test('fingerprintOf：折叠空白 + 小写', () => {
  assert.equal(fingerprintOf('  Hello   World  '), 'hello world')
  assert.equal(fingerprintOf('你好\n\t世界\t测试'), '你好 世界 测试')
})

test('fingerprintOf：截前 24 字符', () => {
  assert.equal(fingerprintOf('a'.repeat(30)), 'a'.repeat(24))
})

test('fingerprintOf：结果 <8 字符返回空串（调用方跳过）', () => {
  assert.equal(fingerprintOf('hi'), '')
  assert.equal(fingerprintOf('short'), '')
  assert.equal(fingerprintOf('1234567'), '')
  assert.equal(fingerprintOf('12345678'), '12345678')
})

test('fingerprintOf：非字符串/空输入 → 空串，不抛出', () => {
  assert.equal(fingerprintOf(undefined), '')
  assert.equal(fingerprintOf(null), '')
  assert.equal(fingerprintOf(''), '')
  assert.equal(fingerprintOf('   \n  '), '')
})

test('normalizeText：共用助手（折叠空白 + 小写，幂等）', () => {
  assert.equal(normalizeText('A  B\tC'), 'a b c')
  assert.equal(normalizeText(undefined), '')
  assert.equal(normalizeText(normalizeText(' X  y ')), normalizeText(' X  y '))
})

/* ================= tracker ================= */

test('recordTurn → 延迟 → verify 命中 → markL3 confirmed，状态 healthy', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const verified = []
  const tracker = createL3Tracker({
    state,
    adapters: {
      cognee: {
        id: 'cognee',
        verifyLastWrite: async (fp, sessionId) => (verified.push([fp, sessionId]), confirmed()),
      },
    },
    timers: mt.timers,
    delays: { cognee: 50 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('你好 世界 记忆回读测试', 'sess-abc')
  assert.equal(mt.size, 1, '记录后挂一个 pending 定时器')
  await mt.fireAll()
  assert.deepEqual(verified, [['你好 世界 记忆回读测试', 'sess-abc']], '指纹与会话身份一并交给 verifyLastWrite')
  const info = state.getStatus().providers.cognee
  assert.equal(info.layers.L3.code, 'confirmed')
  assert.equal(info.layers.L3.ok, true)
  assert.equal(info.status, 'healthy')
  tracker.dispose()
})

test('cognee miss×2 ⇒ 仍 degraded（§6.1 修订：去重实测，L3 不判 down）；confirmed 后恢复 healthy', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  let result = miss()
  const tracker = createL3Tracker({
    state,
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async () => result } },
    timers: mt.timers,
    delays: { cognee: 10 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('第一条用户消息指纹样本一')
  await mt.fireAll()
  assert.equal(state.getStatus().providers.cognee.status, 'degraded', '单次 miss ⇒ degraded')

  tracker.recordTurn('第二条用户消息指纹样本二')
  await mt.fireAll()
  assert.equal(state.getStatus().providers.cognee.status, 'degraded', 'miss 不判 down（cognee 对近重复对话去重，指纹可能永远检索不到）')
  assert.match(state.getStatus().providers.cognee.lastError, /L3 未检索到/)

  result = confirmed()
  tracker.recordTurn('第三条用户消息指纹样本三')
  await mt.fireAll()
  const info = state.getStatus().providers.cognee
  assert.equal(info.status, 'healthy', 'confirmed ⇒（L1/L2 ok）healthy')
  assert.equal(info.lastError, null)
  tracker.dispose()
})

test('cognee：miss → confirmed（streak 清零）→ miss ⇒ 只 degraded 不 down', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const results = [miss(), confirmed(), miss()]
  const tracker = createL3Tracker({
    state,
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async () => results.shift() } },
    timers: mt.timers,
    delays: { cognee: 10 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('甲甲甲甲甲甲甲甲甲甲甲甲')
  await mt.fireAll()
  tracker.recordTurn('乙乙乙乙乙乙乙乙乙乙乙乙')
  await mt.fireAll()
  tracker.recordTurn('丙丙丙丙丙丙丙丙丙丙丙丙')
  await mt.fireAll()
  assert.equal(state.getStatus().providers.cognee.status, 'degraded', 'streak 已被 confirmed 清零')
  tracker.dispose()
})

test('tdai：任何单次 miss ⇒ degraded', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const tracker = createL3Tracker({
    state,
    adapters: { tdai: { id: 'tdai', verifyLastWrite: async () => miss() } },
    timers: mt.timers,
    delays: { tdai: 10 },
    enabledProviders: () => ['tdai'],
  })
  tracker.recordTurn('tdai 回读未命中的指纹样例')
  await mt.fireAll()
  assert.equal(state.getStatus().providers.tdai.status, 'degraded')
  tracker.dispose()
})

test('tdai：no-session ⇒ 不动 layers.L3（无新信息不覆盖已知真相），只记事件', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const noSession = { ok: false, code: 'no-session', layer: 'L3', detail: '暂无活跃会话身份' }
  const tracker = createL3Tracker({
    state,
    adapters: { tdai: { id: 'tdai', verifyLastWrite: async () => noSession } },
    timers: mt.timers,
    delays: { tdai: 10 },
    enabledProviders: () => ['tdai'],
  })
  tracker.recordTurn('会话一指纹样本一二三四')
  await mt.fireAll()
  tracker.recordTurn('会话二指纹样本一二三四')
  await mt.fireAll()
  const info = state.getStatus().providers.tdai
  assert.equal(info.layers.L3.ok, '—')
  assert.equal(info.layers.L3.code, null, 'no-session 不写入层——初始保持 —/null')
  assert.equal(info.status, 'healthy', 'no-session 不判 degraded')
  tracker.dispose()
})

test('verify 抛异常 → markL3(ok:false, code:\'server\')，不向外抛', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const tracker = createL3Tracker({
    state,
    adapters: {
      cognee: {
        id: 'cognee',
        verifyLastWrite: async () => {
          throw new Error('boom')
        },
      },
    },
    timers: mt.timers,
    delays: { cognee: 10 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('异常路径指纹样本一二三')
  await mt.fireAll()
  const info = state.getStatus().providers.cognee
  assert.equal(info.layers.L3.code, 'server')
  assert.equal(info.layers.L3.ok, false)
  assert.ok(info.lastError.includes('boom'))
  tracker.dispose()
})

test('新指纹覆盖旧 pending：旧定时器作废，只有新指纹被 verify', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const verified = []
  const tracker = createL3Tracker({
    state,
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async (fp) => (verified.push(fp), confirmed()) } },
    timers: mt.timers,
    delays: { cognee: 100 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('第一条会很快被覆盖的消息')
  tracker.recordTurn('第二条覆盖后真正生效的消息')
  assert.equal(mt.size, 1, '覆盖后仍只有一个 pending 定时器')
  await mt.fireAll()
  assert.deepEqual(verified, ['第二条覆盖后真正生效的消息'], '旧指纹不得被 verify')
  tracker.dispose()
})

test('dispose 清全部 pending 定时器，不再 verify', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  let calls = 0
  const tracker = createL3Tracker({
    state,
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async () => (++calls, confirmed()) } },
    timers: mt.timers,
    delays: { cognee: 100 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('dispose 之前记录的指纹样例')
  tracker.dispose()
  assert.equal(mt.size, 0)
  await mt.fireAll()
  assert.equal(calls, 0)
})

test('空指纹（<8 字符）直接忽略，不挂定时器', () => {
  const mt = manualTimers()
  const state = createHealthState()
  const tracker = createL3Tracker({
    state,
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async () => confirmed() } },
    timers: mt.timers,
    delays: { cognee: 10 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('太短')
  tracker.recordTurn(undefined)
  tracker.recordTurn('')
  assert.equal(mt.size, 0)
  tracker.dispose()
})

test('未启用 provider 不记录 pending', () => {
  const mt = manualTimers()
  const state = createHealthState()
  const tracker = createL3Tracker({
    state,
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async () => confirmed() } },
    timers: mt.timers,
    delays: { cognee: 10 },
    enabledProviders: () => [],
  })
  tracker.recordTurn('没有启用任何 provider 的指纹')
  assert.equal(mt.size, 0)
  tracker.dispose()
})

test('adapter 无 verifyLastWrite → 不挂定时器，L3 层保持 —（只记 unsupported 观测事件）', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const tracker = createL3Tracker({
    state,
    adapters: { legacy: { id: 'legacy', probeLight: async () => ({}) } },
    timers: mt.timers,
    delays: { legacy: 10 },
    enabledProviders: () => ['legacy'],
  })
  tracker.recordTurn('旧版适配器没有 L3 能力的指纹')
  assert.equal(mt.size, 0)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const info = state.getStatus().providers.legacy
  // unsupported = 「没有新信息」：不动层、不改状态，只记观测事件（markL3 早退）
  assert.equal(info.layers.L3.ok, '—')
  assert.equal(info.layers.L3.code, null)
  assert.equal(info.status, 'healthy')
  assert.equal(info.lastError, null)
  const l3Events = (await state.readEvents()).filter((e) => e.layer === 'L3' && e.code === 'unsupported')
  assert.equal(l3Events.length, 1)
  assert.match(l3Events[0].detail, /暂不支持 L3/)
  tracker.dispose()
})

test('不同 provider 各自独立 pending（同轮各挂一个）', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const verified = []
  const tracker = createL3Tracker({
    state,
    adapters: {
      cognee: { id: 'cognee', verifyLastWrite: async (fp, sid) => (verified.push(`cognee:${fp}:${sid}`), confirmed()) },
      tdai: { id: 'tdai', verifyLastWrite: async (fp, sid) => (verified.push(`tdai:${fp}:${sid}`), confirmed()) },
    },
    timers: mt.timers,
    delays: { cognee: 10, tdai: 20 },
    enabledProviders: () => ['cognee', 'tdai'],
  })
  tracker.recordTurn('两个 provider 各自回读的指纹', 'sess-9')
  assert.equal(mt.size, 2)
  await mt.fireAll()
  assert.deepEqual(verified.sort(), [
    'cognee:两个 provider 各自回读的指纹:sess-9',
    'tdai:两个 provider 各自回读的指纹:sess-9',
  ], '同一 sessionId 传给每个 provider')
  tracker.dispose()
})

test('recordTurn 整体不抛出：state/adapters 打炸也不影响调用方', async () => {
  const mt = manualTimers()
  const tracker = createL3Tracker({
    state: { markL3: () => { throw new Error('state炸了') } },
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async () => confirmed() } },
    timers: mt.timers,
    delays: { cognee: 10 },
    enabledProviders: () => ['cognee'],
  })
  assert.doesNotThrow(() => tracker.recordTurn('state 打炸也不抛出的指纹样例'))
  tracker.dispose()
  assert.doesNotThrow(() => tracker.dispose(), 'dispose 幂等')
})

test('recordTurn 未带会话 id ⇒ verifyLastWrite 收到空会话身份（由适配器走 no-session 短路）', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const seen = []
  const tracker = createL3Tracker({
    state,
    adapters: {
      tdai: { id: 'tdai', verifyLastWrite: async (fp, sid) => (seen.push(sid), { ok: false, code: 'no-session', layer: 'L3', detail: '暂无活跃会话身份' }) },
    },
    timers: mt.timers,
    delays: { tdai: 10 },
    enabledProviders: () => ['tdai'],
  })
  tracker.recordTurn('没有会话身份的回读指纹样例')
  await mt.fireAll()
  assert.deepEqual(seen, [undefined], '未传 sessionId 透传 undefined')
  const info = state.getStatus().providers.tdai
  assert.equal(info.layers.L3.ok, '—')
  assert.equal(info.status, 'healthy')
  tracker.dispose()
})

/* ================= miss 重试（spec §6.2 校准：tdai BM25 索引构建滞后） ================= */

function collectTransitions(state) {
  const seen = []
  const off = state.onTransition((event) => seen.push(event))
  return { seen, off }
}

function makeTracker(mt, state, options, delays = { tdai: 10 }, missRetryDelays = { tdai: 90 }) {
  return createL3Tracker({
    state,
    adapters: { tdai: options.adapter },
    timers: mt.timers,
    delays,
    missRetryDelays,
    enabledProviders: () => ['tdai'],
  })
}

test('tdai 首验 miss → 90s 重试命中 ⇒ confirmed + degraded→healthy 迁移', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const seen = collectTransitions(state)
  let result = miss()
  const calls = []
  const tracker = makeTracker(mt, state, {
    adapter: { id: 'tdai', verifyLastWrite: async (fp, sid) => (calls.push([fp, sid]), result) },
  })
  tracker.recordTurn('首验未中重试命中的指纹样例', 'sess-r1')
  await mt.fireNext()
  assert.equal(state.getStatus().providers.tdai.status, 'degraded', '首验 miss 即 degraded')
  assert.deepEqual(calls, [['首验未中重试命中的指纹样例', 'sess-r1']])
  assert.equal(mt.size, 1, 'miss 后挂重试定时器')

  result = confirmed()
  await mt.fireNext()
  const info = state.getStatus().providers.tdai
  assert.equal(info.layers.L3.code, 'confirmed', '重试命中 ⇒ confirmed')
  assert.equal(info.status, 'healthy')
  const recover = seen.seen.filter((t) => t.from === 'degraded' && t.to === 'healthy')
  assert.equal(recover.length, 1, 'degraded→healthy 迁移一次')
  assert.equal(calls.length, 2, '恰好 verify 两次（首验 + 重试）')
  tracker.dispose()
})

test('tdai 首验 miss → 重试仍 miss ⇒ degraded 且只 mark 一次（重试不无限循环）', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const marks = []
  const spyState = {
    markL3: (id, r) => (marks.push(r.code), state.markL3(id, r)),
  }
  let calls = 0
  const tracker = makeTracker(mt, spyState, {
    adapter: { id: 'tdai', verifyLastWrite: async () => (++calls, miss()) },
  })
  tracker.recordTurn('重试仍未命中的指纹样例一二')
  await mt.fireAll()
  assert.equal(state.getStatus().providers.tdai.status, 'degraded')
  assert.equal(marks.length, 2, '恰好 markL3 两次（首验 + 重试），无无限循环')
  assert.deepEqual(marks, ['miss', 'miss'])
  assert.equal(calls, 2)
  assert.equal(mt.size, 0, '重试后不再排新定时器')
  tracker.dispose()
})

test('重试等待期间新指纹覆盖 ⇒ 旧重试取消，走新一轮（旧指纹不再 verify）', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  const calls = []
  const tracker = makeTracker(mt, state, {
    adapter: { id: 'tdai', verifyLastWrite: async (fp) => (calls.push(fp), miss()) },
  })
  tracker.recordTurn('旧指纹会被新轮覆盖的样例', 'sess-r3')
  await mt.fireNext()
  assert.equal(mt.size, 1, '重试定时器挂起')
  tracker.recordTurn('新指纹覆盖后真正生效的样例', 'sess-r3')
  assert.equal(mt.size, 1, '覆盖后仍只有一轮 pending（旧重试已取消）')
  await mt.fireNext()
  assert.deepEqual(calls, ['旧指纹会被新轮覆盖的样例', '新指纹覆盖后真正生效的样例'], '旧指纹的重试不得执行')
  await mt.fireNext()
  assert.deepEqual(calls.length, 3, '新指纹自己的重试正常执行')
  tracker.dispose()
})

test('dispose 清重试定时器，重试不再执行', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  let calls = 0
  const tracker = makeTracker(mt, state, {
    adapter: { id: 'tdai', verifyLastWrite: async () => (++calls, miss()) },
  })
  tracker.recordTurn('dispose 清重试定时器的指纹样例')
  await mt.fireNext()
  assert.equal(mt.size, 1)
  tracker.dispose()
  assert.equal(mt.size, 0)
  await mt.fireAll()
  assert.equal(calls, 1, '重试被取消')
})

test('cognee（未配置 missRetryDelays）miss 后不排重试', async () => {
  const mt = manualTimers()
  const state = createHealthState()
  let calls = 0
  const tracker = createL3Tracker({
    state,
    adapters: { cognee: { id: 'cognee', verifyLastWrite: async () => (++calls, miss()) } },
    timers: mt.timers,
    delays: { cognee: 10 },
    enabledProviders: () => ['cognee'],
  })
  tracker.recordTurn('cognee 单次验证即可靠的指纹样例')
  await mt.fireAll()
  assert.equal(calls, 1, 'cognee 无重试')
  assert.equal(mt.size, 0)
  tracker.dispose()
})

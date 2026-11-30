/**
 * Task 4 调度器测试：手动 timers 桩，绝不真等 10 分钟。
 * 覆盖 brief 七场景：
 * 1. standard 档注册轻/中两个 interval；start 幂等
 * 2. 探针失败 → 复测仍败 → down 迁移事件一次（确认后才 markProbe）
 * 3. 失败 → 复测成功 → 无迁移事件、状态 healthy、markProbe 记成功
 * 4. 持续 down 的后续心跳失败不再发迁移事件
 * 5. off 档 / disabled provider 不注册任何东西
 * 6. stop 后无残留定时器
 * 7. maybeSessionProbe 节流
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createHealthState } from '../state.js'
import { TIER_INTERVALS_MIN, createScheduler } from '../scheduler.js'

/* ================= timers 手动桩 ================= */

function makeTimers(startNow = 1_000_000) {
  let now = startNow
  const timers = []
  const stub = {
    Date: { now: () => now },
    setTimeout(fn, ms) {
      const t = { kind: 'timeout', fn, ms, cancelled: false }
      timers.push(t)
      return t
    },
    clearTimeout(t) {
      if (t) t.cancelled = true
    },
    setInterval(fn, ms) {
      const t = { kind: 'interval', fn, ms, cancelled: false }
      timers.push(t)
      return t
    },
    clearInterval(t) {
      if (t) t.cancelled = true
    },
    now: () => now,
    advance(ms) {
      now += ms
    },
    pending() {
      return timers.filter((t) => !t.cancelled)
    },
    pendingIntervals() {
      return stub.pending().filter((t) => t.kind === 'interval')
    },
    pendingTimeouts() {
      return stub.pending().filter((t) => t.kind === 'timeout')
    },
    /** 触发一个定时器回调，返回其返回值（探针 promise），便于 await。 */
    async fire(t) {
      assert.ok(!t.cancelled, '不应触发已取消的定时器')
      if (t.kind === 'timeout') t.cancelled = true // 单次语义：触发即出队
      return await t.fn()
    },
    /** 触发全部未决 timeout 回调并等它们落地。 */
    async fireAllTimeouts() {
      const outs = []
      for (const t of stub.pendingTimeouts()) {
        t.cancelled = true
        const out = t.fn()
        if (out && typeof out.then === 'function') outs.push(out)
      }
      await Promise.all(outs)
    },
  }
  return stub
}

/* ================= 公共夹具 ================= */

function result(ok, code, layer, detail = '') {
  return { ok, code, layer, detail: ok ? '' : detail, latencyMs: 5 }
}

/** 单 adapter（cognee）夹具：probe 结果可现场改写。 */
function setup({ tier = 'standard', enabled = true, providers = ['cognee'] } = {}) {
  const probeCounts = { light: 0, medium: 0 }
  const outcomes = { light: () => result(true, 'ok', 'L1'), medium: () => result(true, 'ok', 'L2') }
  const adapter = {
    id: 'cognee',
    async probeLight() {
      probeCounts.light += 1
      return outcomes.light()
    },
    async probeMedium() {
      probeCounts.medium += 1
      return outcomes.medium()
    },
  }
  const state = createHealthState() // 纯内存态
  const timers = makeTimers()
  const hubConfig = {
    providers: Object.fromEntries(providers.map((id) => [id, { enabled, tier }])),
  }
  const transitions = []
  state.onTransition((t) => transitions.push(t))
  const scheduler = createScheduler({
    adapters: [adapter],
    state,
    hubConfig,
    timers,
    recheckDelayMs: 30_000,
    sessionProbeThrottleMs: 1_800_000,
  })
  return { scheduler, state, timers, probeCounts, outcomes, transitions, adapter }
}

/* ================= 评审修复：stop 后在途回调不得写 state / 不得重注册定时器 ================= */

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 给 state.markProbe 装计数 spy。 */
function spyMarkProbe(state) {
  const real = state.markProbe.bind(state)
  let calls = 0
  state.markProbe = (...args) => {
    calls += 1
    return real(...args)
  }
  return { get calls() { return calls } }
}

/** 微任务/宏任务排空，让在途探针结算落地。 */
async function drain() {
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
}

test('fix: interval 探针在途时 stop() → 失败结算后不得注册复测、不得 markProbe', async () => {
  const env = setup({ tier: 'standard' })
  const mark = spyMarkProbe(env.state)
  env.scheduler.start()

  const gate = deferred()
  env.outcomes.light = () => gate.promise // 探针挂起
  const lightInterval = env.timers
    .pendingIntervals()
    .find((t) => t.ms === TIER_INTERVALS_MIN.standard.light * 60_000)
  await env.timers.fire(lightInterval) // probeTier 在途（挂起中）

  env.scheduler.stop()
  gate.resolve(result(false, 'server', 'L1', 'after stop'))
  await drain()

  assert.equal(env.timers.pendingTimeouts().length, 0, 'stop 后失败结算不得注册新复测 setTimeout')
  assert.equal(mark.calls, 0, 'stop 后失败结算不得调用 state.markProbe')
})

test('fix: 在途复测落地于 stop 之后 → markProbe 未被调用、无新定时器', async () => {
  const env = setup({ tier: 'standard' })
  const mark = spyMarkProbe(env.state)
  env.scheduler.start()

  env.outcomes.light = () => result(false, 'unreachable', 'L1', 'down')
  await env.scheduler.probeNow('cognee', { tier: 'light' })
  const timeouts = env.timers.pendingTimeouts()
  assert.equal(timeouts.length, 1)

  const gate = deferred()
  env.outcomes.light = () => gate.promise // 复测将挂起
  env.scheduler.stop()
  await timeouts[0].fn() // 幽灵复测定时器被手动触发（stop 已清登记，但回调闭包仍在）
  gate.resolve(result(true, 'ok', 'L1')) // 复测成功落地于 stop 之后
  await drain()

  assert.equal(mark.calls, 0, 'stop 后复测落地不得调用 state.markProbe')
  assert.equal(env.timers.pending().length, 0, '不得有新定时器残留')
})

test('fix(残余): 在途探针【成功】落地于 stop 之后 → markProbe 未被调用', async () => {
  const env = setup({ tier: 'standard' })
  const mark = spyMarkProbe(env.state)
  env.scheduler.start()

  const gate = deferred()
  env.outcomes.light = () => gate.promise // 探针挂起
  await env.timers.fire(
    env.timers
      .pendingIntervals()
      .find((t) => t.ms === TIER_INTERVALS_MIN.standard.light * 60_000),
  )
  env.scheduler.stop() // 成功结论落地于 stop 之后
  gate.resolve(result(true, 'ok', 'L1'))
  await drain()

  assert.equal(mark.calls, 0, 'stop 后在途成功探针不得调用 state.markProbe（幽灵 recover）')
  assert.equal(env.timers.pending().length, 0)
})

test('fix(残余): 复测回调已开始（过守卫）后 stop → post-await 守卫丢弃结论', async () => {
  const env = setup({ tier: 'standard' })
  const mark = spyMarkProbe(env.state)
  env.scheduler.start()

  env.outcomes.light = () => result(false, 'unreachable', 'L1', 'down')
  await env.scheduler.probeNow('cognee', { tier: 'light' })
  const timeouts = env.timers.pendingTimeouts()
  assert.equal(timeouts.length, 1)

  const gate = deferred()
  env.outcomes.light = () => gate.promise // 复测挂起
  timeouts[0].cancelled = true // 单次语义：即出队（直调 fn 绕过 fire 的出队）
  const cbDone = timeouts[0].fn() // 先触发：代际守卫放行、runProbe 已在途
  assert.equal(env.probeCounts.light, 2, '复测探针应真实发起（证明守卫未被提前 return）')
  env.scheduler.stop() // 复测在途期间 stop
  gate.resolve(result(true, 'ok', 'L1'))
  await cbDone
  await drain()

  assert.equal(mark.calls, 0, 'post-await 守卫应丢弃 stop 期间落地的复测结论')
  assert.equal(env.timers.pending().length, 0)
})

test('fix(残余): 复测探针 reject 落地于 stop 之后 → catch 守卫丢弃兜底失败结论', async () => {
  const env = setup({ tier: 'standard' })
  const mark = spyMarkProbe(env.state)
  env.scheduler.start()

  env.outcomes.light = () => result(false, 'unreachable', 'L1', 'down')
  await env.scheduler.probeNow('cognee', { tier: 'light' })
  const timeouts = env.timers.pendingTimeouts()
  assert.equal(timeouts.length, 1)

  const gate = deferred()
  env.outcomes.light = () => gate.promise
  const cbDone = timeouts[0].fn() // 触发复测（探针在途；单次语义：即出队）
  timeouts[0].cancelled = true // 直调 fn 绕过 fire 的出队，这里补齐单次语义
  env.scheduler.stop()
  gate.promise.catch(() => {}) // 防 unhandled rejection
  gate.reject(new Error('probe blew up'))
  await cbDone.catch(() => {})
  await drain()

  assert.equal(mark.calls, 0, 'catch 兜底路径同样不得在 stop 后写 state')
  assert.equal(env.timers.pending().length, 0)
})

/* ================= 场景 1：频率档 interval ================= */

test('TIER_INTERVALS_MIN 档位数值与 brief 一致', () => {
  assert.deepEqual(TIER_INTERVALS_MIN, {
    off: null,
    eco: { light: 30, medium: 60 },
    standard: { light: 10, medium: 30 },
    frequent: { light: 5, medium: 15 },
  })
})

test('场景1: standard 档注册 light/medium 两个 interval，start 幂等', async () => {
  const env = setup({ tier: 'standard' })
  env.scheduler.start()
  env.scheduler.start() // 幂等：不叠加
  const intervals = env.timers.pendingIntervals()
  assert.equal(intervals.length, 2, `应恰好 2 个 interval，实际 ${intervals.length}`)
  assert.deepEqual(
    intervals.map((t) => t.ms).sort((a, b) => a - b),
    [
      TIER_INTERVALS_MIN.standard.light * 60_000,
      TIER_INTERVALS_MIN.standard.medium * 60_000,
    ],
  )
})

/* ================= 场景 2：失败→复测失败→down 一次 ================= */

test('场景2: 探针失败→复测仍败→down 迁移事件恰好一次；未确认结果不进 state', async () => {
  const env = setup({ tier: 'standard' })
  env.outcomes.light = () => result(false, 'unreachable', 'L1', 'ECONNREFUSED')

  await env.scheduler.probeNow('cognee', { tier: 'light' })

  // 确认之前：state 里不能有任何失败记录（无 probe 事件、无迁移）
  const before = env.state.snapshot()
  assert.equal(before.events.filter((e) => e.ok === false).length, 0, '未确认失败不得进 state')
  assert.equal(env.transitions.length, 0)
  assert.equal(before.providers.cognee?.status ?? 'healthy', 'healthy')

  // 复测定时器已注册，间隔 = recheckDelayMs
  const timeouts = env.timers.pendingTimeouts()
  assert.equal(timeouts.length, 1, '失败后应注册一个复测 setTimeout')
  assert.equal(timeouts[0].ms, 30_000)

  // 复测仍失败
  await env.timers.fire(timeouts[0])

  assert.equal(env.transitions.length, 1, '应恰好一次 down 迁移')
  assert.equal(env.transitions[0].to, 'down')
  const snap = env.state.snapshot()
  assert.equal(snap.providers.cognee.status, 'down')
  assert.equal(snap.providers.cognee.layers.L1.ok, false)
})

/* ================= 场景 3：失败→复测成功→无事件 ================= */

test('场景3: 失败→复测成功→无迁移事件、状态 healthy、lastCheckAt 记探针时间', async () => {
  const env = setup({ tier: 'standard' })
  env.outcomes.light = () => result(false, 'timeout', 'L1', 'abort')

  await env.scheduler.probeNow('cognee', { tier: 'light' })
  const probeAt = env.timers.now()
  const timeouts = env.timers.pendingTimeouts()
  assert.equal(timeouts.length, 1)

  // 复测成功
  env.outcomes.light = () => result(true, 'ok', 'L1')
  await env.timers.fire(timeouts[0])

  assert.equal(env.transitions.length, 0, '复测成功不应产生任何迁移事件')
  const snap = env.state.snapshot()
  assert.equal(snap.providers.cognee.status, 'healthy')
  // 把探针（首轮）延迟记进 lastCheckAt：复测前推进过时钟，但 markProbe 用首轮时间
  assert.equal(snap.providers.cognee.lastCheckAt, probeAt)
  assert.equal(snap.providers.cognee.layers.L1.ok, true)
  // 事件里只有确认成功的 probe 行，没有失败行
  const events = snap.events
  assert.equal(events.filter((e) => e.ok === false).length, 0)
  assert.equal(events.filter((e) => e.event === 'probe' && e.ok === true).length, 1)
})

/* ================= 场景 4：持续 down 的心跳不重复迁移 ================= */

test('场景4: 已 down 后续心跳失败不再发迁移事件，只追加 probe 行', async () => {
  const env = setup({ tier: 'standard' })
  env.scheduler.start()
  env.outcomes.light = () => result(false, 'unreachable', 'L1', 'ECONNREFUSED')

  // 第一次失败确认 → down
  await env.scheduler.probeNow('cognee', { tier: 'light' })
  await env.timers.fireAllTimeouts()
  assert.equal(env.transitions.length, 1)

  // 后续心跳（interval 回调）再失败 → 复测 → 仍 down
  env.timers.advance(TIER_INTERVALS_MIN.standard.light * 60_000)
  const intervals = env.timers.pendingIntervals()
  const lightInterval = intervals.find((t) => t.ms === TIER_INTERVALS_MIN.standard.light * 60_000)
  await env.timers.fire(lightInterval)
  await env.timers.fireAllTimeouts()

  assert.equal(env.transitions.length, 1, 'down→down 不得再次触发迁移事件')
  const events = env.state.snapshot().events
  assert.ok(events.filter((e) => e.event === 'probe' && e.ok === false).length >= 2, '应追加第二条失败 probe 行')
})

/* ================= 场景 5：off / disabled 不注册 ================= */

test('场景5: off 档不注册 interval；disabled provider 同样不注册', async () => {
  const envOff = setup({ tier: 'off' })
  envOff.scheduler.start()
  assert.equal(envOff.timers.pending().length, 0, 'off 档不得注册任何定时器')

  const envDisabled = setup({ tier: 'standard', enabled: false })
  envDisabled.scheduler.start()
  assert.equal(envDisabled.timers.pending().length, 0, 'disabled provider 不得注册任何定时器')
})

/* ================= 场景 6：stop 清全部定时器 ================= */

test('场景6: stop 后无残留定时器（interval 与在途复测 timeout 都被清）', async () => {
  const env = setup({ tier: 'standard' })
  env.scheduler.start()
  assert.equal(env.timers.pendingIntervals().length, 2)

  // 制造一个在途复测 timeout
  env.outcomes.light = () => result(false, 'server', 'L1', '500')
  await env.scheduler.probeNow('cognee', { tier: 'light' })
  assert.equal(env.timers.pendingTimeouts().length, 1)

  env.scheduler.stop()
  assert.equal(env.timers.pending().length, 0, 'stop 必须清空全部未决定时器')
  assert.equal(env.timers.pendingIntervals().length, 0)
  assert.equal(env.timers.pendingTimeouts().length, 0)

  // stop 后触发的回调已是取消状态（不产生副作用）
  env.scheduler.stop() // 二次 stop 不抛
})

/* ================= 场景 7：maybeSessionProbe 节流 ================= */

test('场景7: 首轮深检全部 enabled provider；节流窗口内跳过；窗口过后再执行', async () => {
  const env = setup({
    providers: ['cognee', 'tdai'],
    tier: 'standard',
  })
  // 第二个 adapter
  const tdai = {
    id: 'tdai',
    async probeLight() {
      env.probeCounts.tdaiLight = (env.probeCounts.tdaiLight ?? 0) + 1
      return result(true, 'ok', 'L1')
    },
    async probeMedium() {
      env.probeCounts.tdaiMedium = (env.probeCounts.tdaiMedium ?? 0) + 1
      return result(true, 'ok', 'L2')
    },
  }
  env.adaptersExtra = tdai
  // 重建 scheduler 带两个 adapter
  const state2 = createHealthState()
  const transitions2 = []
  state2.onTransition((t) => transitions2.push(t))
  const timers2 = makeTimers()
  const sched2 = createScheduler({
    adapters: [env.adapter, tdai],
    state: state2,
    hubConfig: { providers: { cognee: { enabled: true, tier: 'standard' }, tdai: { enabled: true, tier: 'eco' } } },
    timers: timers2,
    recheckDelayMs: 30_000,
    sessionProbeThrottleMs: 1_800_000,
  })

  const t0 = timers2.now()
  await sched2.maybeSessionProbe()
  assert.equal(env.probeCounts.light, 1, 'cognee L1 应探一次')
  assert.equal(env.probeCounts.medium, 1, 'cognee L2 应探一次')
  assert.equal(env.probeCounts.tdaiLight, 1)
  assert.equal(env.probeCounts.tdaiMedium, 1)

  // 节流窗口内：跳过
  timers2.advance(60_000)
  await sched2.maybeSessionProbe()
  assert.equal(env.probeCounts.light, 1, '节流窗口内不得重探')
  assert.equal(env.probeCounts.medium, 1)

  // 窗口外：重新深检
  timers2.advance(1_800_000)
  assert.ok(timers2.now() - t0 >= 1_800_000)
  await sched2.maybeSessionProbe()
  assert.equal(env.probeCounts.light, 2)
  assert.equal(env.probeCounts.medium, 2)
  assert.equal(env.probeCounts.tdaiLight, 2)
  assert.equal(env.probeCounts.medium, 2)
  assert.equal(transitions2.length, 0)
})

/* ================= 补充：复测防抖 ================= */

test('补充: 复测在途时重复失败不叠加 setTimeout', async () => {
  const env = setup({ tier: 'standard' })
  env.outcomes.light = () => result(false, 'unreachable', 'L1', 'down')

  await env.scheduler.probeNow('cognee', { tier: 'light' })
  await env.scheduler.probeNow('cognee', { tier: 'light' }) // 复测定时器未触发期间再次失败
  const timeouts = env.timers.pendingTimeouts()
  assert.equal(timeouts.length, 1, '同一 provider 同层只能有一个在途复测')

  // 复测仍失败后，新的失败才允许再次注册
  await env.timers.fire(timeouts[0])
  assert.equal(env.transitions.length, 1)
  await env.scheduler.probeNow('cognee', { tier: 'light' })
  assert.equal(env.timers.pendingTimeouts().length, 1, '复测完成后新失败可再次注册复测')
})

test('补充: deep 档顺序跑 light+medium；interval 回调按对应单项跑', async () => {
  const env = setup({ tier: 'standard' })
  env.scheduler.start()
  await env.scheduler.probeNow('cognee', { tier: 'deep' })
  assert.equal(env.probeCounts.light, 1)
  assert.equal(env.probeCounts.medium, 1, 'deep 应跑 light+medium 两项')

  const lightInterval = env.timers
    .pendingIntervals()
    .find((t) => t.ms === TIER_INTERVALS_MIN.standard.light * 60_000)
  env.timers.advance(TIER_INTERVALS_MIN.standard.light * 60_000)
  await env.timers.fire(lightInterval)
  assert.equal(env.probeCounts.light, 2)
  assert.equal(env.probeCounts.medium, 1, 'light interval 只跑 light 单项')
})

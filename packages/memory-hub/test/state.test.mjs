/**
 * Task 3 状态机 + 事件存储钉死测试。
 * 用例分组对应 brief 语义：迁移矩阵 / L1+L2 判定 / 200 条滚动截断 /
 * state.json roundtrip / 写盘失败不抛出 / snapshot 形状。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_EVENTS_FILE,
  DEFAULT_MAX_EVENTS,
  DEFAULT_STATE_FILE,
  aggregateStatus,
  createHealthState,
} from '../state.js'

/* ================= 桩与工具 ================= */

function probeOk(layer, extra = {}) {
  return { ok: true, code: 'ok', layer, detail: '', latencyMs: 3, ...extra }
}

function probeFail(layer, extra = {}) {
  return {
    ok: false,
    code: 'unreachable',
    layer,
    detail: 'connect ECONNREFUSED 127.0.0.1',
    latencyMs: 3,
    ...extra,
  }
}

async function withTmpDir(run) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-hub-t3-'))
  try {
    return await run({
      dir,
      stateFile: join(dir, 'state.json'),
      eventsFile: join(dir, 'events.jsonl'),
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function collectTransitions(state) {
  const seen = []
  const off = state.onTransition((event) => seen.push(event))
  return { seen, off }
}

async function readLines(path) {
  const raw = await readFile(path, 'utf8')
  return raw.split('\n').filter((line) => line.trim() !== '')
}

/* ================= 默认常量 ================= */

test('默认存储：~/.dsh/memory-hub/{state.json,events.jsonl}，maxEvents=200', () => {
  assert.equal(DEFAULT_MAX_EVENTS, 200)
  assert.ok(DEFAULT_STATE_FILE.endsWith(join('.dsh', 'memory-hub', 'state.json')))
  assert.ok(DEFAULT_EVENTS_FILE.endsWith(join('.dsh', 'memory-hub', 'events.jsonl')))
})

/* ================= aggregateStatus 纯函数 ================= */

test('aggregateStatus：任一 down ⇒ down；任一 degraded ⇒ degraded；否则 healthy', () => {
  assert.equal(aggregateStatus({}), 'healthy')
  assert.equal(
    aggregateStatus({ cognee: { status: 'healthy' }, tdai: { status: 'healthy' } }),
    'healthy',
  )
  assert.equal(
    aggregateStatus({ cognee: { status: 'healthy' }, tdai: { status: 'degraded' } }),
    'degraded',
  )
  assert.equal(
    aggregateStatus({ cognee: { status: 'down' }, tdai: { status: 'degraded' } }),
    'down',
  )
  // 容忍调用方传裸字符串、非法状态值（不能被它们带偏）
  assert.equal(aggregateStatus({ cognee: 'down' }), 'down')
  assert.equal(aggregateStatus({ cognee: { status: 'weird' } }), 'healthy')
  assert.equal(aggregateStatus(null), 'healthy')
})

/* ================= L1 + L2 判定 ================= */

test('markProbe：L1+L2 全 ok ⇒ healthy，分层明细带 code/at/detail', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 1000)
  assert.equal(state.getStatus().providers.cognee.status, 'healthy')
  assert.equal(state.getStatus().providers.cognee.lastCheckAt, 1000)
  assert.equal(state.getStatus().providers.cognee.lastOkAt, 1000)

  state.markProbe('cognee', probeOk('L2', { code: 'no-data', detail: 'NoDataError' }), 2000)
  const status = state.getStatus()
  assert.equal(status.providers.cognee.status, 'healthy')
  assert.equal(status.aggregate, 'healthy')
  assert.deepEqual(status.providers.cognee.layers.L1, {
    ok: true,
    code: 'ok',
    at: 1000,
    detail: '',
  })
  assert.deepEqual(status.providers.cognee.layers.L2, {
    ok: true,
    code: 'no-data',
    at: 2000,
    detail: 'NoDataError',
  })
  assert.equal(status.providers.cognee.lastCheckAt, 2000)
})

test('markProbe：L2 失败 ⇒ down（任一 layer !ok 即 down，不需两层都失败）', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 1000)
  state.markProbe('cognee', probeFail('L2', { code: 'timeout', detail: 'aborted' }), 2000)

  const status = state.getStatus()
  assert.equal(status.providers.cognee.status, 'down')
  assert.equal(status.aggregate, 'down')
  assert.equal(status.providers.cognee.layers.L1.ok, true)
  assert.equal(status.providers.cognee.layers.L2.ok, false)
  assert.equal(status.providers.cognee.lastCheckAt, 2000)
  assert.equal(status.providers.cognee.lastOkAt, 1000)
  assert.match(status.providers.cognee.lastError, /timeout/)
})

test('markProbe：L1 失败 ⇒ down；只有一层成功也算 healthy（未探测层不判失败）', () => {
  const state = createHealthState()
  state.markProbe('tdai', probeFail('L1', { code: 'auth', detail: '401' }), 500)
  assert.equal(state.getStatus().providers.tdai.status, 'down')
  assert.match(state.getStatus().providers.tdai.lastError, /401/)

  const fresh = createHealthState()
  fresh.markProbe('tdai', probeOk('L1'), 600)
  assert.equal(fresh.getStatus().providers.tdai.status, 'healthy')
})

test('markProbe：L3 不参与 M1 判定，固定显示 ok:"—" 且忽略其结果', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 1000)
  state.markProbe('cognee', probeOk('L2'), 2000)
  state.markProbe('cognee', probeFail('L3', { code: 'server', detail: 'L3 boom' }), 3000)

  const status = state.getStatus()
  assert.equal(status.providers.cognee.status, 'healthy')
  assert.equal(status.providers.cognee.layers.L3.ok, '—')
  assert.equal(status.providers.cognee.lastCheckAt, 2000, 'L3 结果整条忽略，不推进检查时间')
})

test('未探测过的层显示 —（L1/L2/L3 统一渲染契约）', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 1000)
  const layers = state.getStatus().providers.cognee.layers
  assert.equal(layers.L1.ok, true)
  assert.equal(layers.L2.ok, '—')
  assert.equal(layers.L3.ok, '—')
  assert.equal(layers.L2.code, null)
  assert.equal(layers.L2.at, null)
  assert.equal(layers.L2.detail, '')
})

test('markProbe：provider 之间互相独立，聚合取最差', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 1000)
  state.markProbe('tdai', probeFail('L1'), 1100)

  const status = state.getStatus()
  assert.equal(status.providers.cognee.status, 'healthy')
  assert.equal(status.providers.tdai.status, 'down')
  assert.equal(status.aggregate, 'down')
})

test('markProbe：结果缺省字段归一化（layer 缺省按 L1，不产生 undefined）', () => {
  const state = createHealthState()
  state.markProbe('cognee', { ok: false }, 700)
  const entry = state.getStatus().providers.cognee
  assert.equal(entry.layers.L1.ok, false)
  assert.equal(entry.layers.L1.code, null)
  assert.equal(entry.layers.L1.detail, '')
  assert.equal(entry.layers.L1.at, 700)
  assert.equal(typeof entry.lastError, 'string')
  assert.notEqual(entry.lastError, '')
})

test('markProbe：at 缺省取当前时间（毫秒）', () => {
  const state = createHealthState()
  const before = Date.now()
  state.markProbe('cognee', probeOk('L1'))
  const entry = state.getStatus().providers.cognee
  assert.equal(typeof entry.lastCheckAt, 'number')
  assert.ok(entry.lastCheckAt >= before)
  assert.ok(entry.lastCheckAt <= Date.now())
})

test('markProbe：空 providerId 视为编程错误 ⇒ TypeError', () => {
  const state = createHealthState()
  assert.throws(() => state.markProbe('', probeOk('L1')), TypeError)
  assert.throws(() => state.markProbe(undefined, probeOk('L1')), TypeError)
})

/* ================= 迁移矩阵 ================= */

test('迁移矩阵：healthy→down 一次、down 期间重复失败不再触发、down→healthy 一次 recover', () => {
  const state = createHealthState()
  const { seen } = collectTransitions(state)

  state.markProbe('cognee', probeOk('L1'), 100)
  state.markProbe('cognee', probeOk('L2'), 200)
  assert.equal(seen.length, 0, 'healthy→healthy 不触发迁移')

  state.markProbe('cognee', probeFail('L2', { code: 'timeout', detail: 'aborted' }), 300)
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0], {
    providerId: 'cognee',
    from: 'healthy',
    to: 'down',
    at: 300,
    detail: 'L2 timeout aborted',
  })

  // down 期间重复失败：同一故障的重复测量，不得重复发迁移事件
  state.markProbe('cognee', probeFail('L2'), 400)
  state.markProbe('cognee', probeFail('L1'), 500)
  state.markProbe('cognee', probeFail('L2', { code: 'unreachable' }), 600)
  assert.equal(seen.length, 1, 'down→down 不触发')

  // 单层恢复但另一层仍是失败态 ⇒ 仍 down，不发事件
  state.markProbe('cognee', probeOk('L1'), 700)
  assert.equal(seen.length, 1)
  assert.equal(state.getStatus().providers.cognee.status, 'down')

  state.markProbe('cognee', probeOk('L2'), 800)
  assert.equal(seen.length, 2)
  assert.equal(seen[1].from, 'down')
  assert.equal(seen[1].to, 'healthy')
  assert.equal(seen[1].at, 800)
})

test('markDegraded：healthy→degraded 一次；重复 markDegraded 不触发；degraded→healthy 为 recover', () => {
  const state = createHealthState()
  const { seen } = collectTransitions(state)

  state.markProbe('cognee', probeOk('L1'), 100)
  state.markDegraded('cognee', 'L3 未确认')
  assert.equal(state.getStatus().providers.cognee.status, 'degraded')
  assert.equal(state.getStatus().providers.cognee.lastError, 'L3 未确认')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].from, 'healthy')
  assert.equal(seen[0].to, 'degraded')
  assert.equal(seen[0].detail, 'L3 未确认')

  state.markDegraded('cognee', 'L3 仍未确认')
  assert.equal(seen.length, 1, 'degraded→degraded 不触发')

  state.markProbe('cognee', probeOk('L1'), 900)
  assert.equal(state.getStatus().providers.cognee.status, 'healthy')
  assert.equal(state.getStatus().providers.cognee.lastError, null)
  assert.equal(seen.length, 2)
  assert.equal(seen[1].to, 'healthy')
})

test('down→degraded→healthy 每次迁移各触发一次', () => {
  const state = createHealthState()
  const { seen } = collectTransitions(state)

  state.markProbe('tdai', probeFail('L1'), 100)
  state.markDegraded('tdai', '部分异常')
  state.markProbe('tdai', probeOk('L1'), 300)

  assert.deepEqual(
    seen.map((event) => [event.from, event.to]),
    [
      ['healthy', 'down'],
      ['down', 'degraded'],
      ['degraded', 'healthy'],
    ],
  )
})

test('onTransition：取消订阅生效且幂等；监听器抛错不污染状态机与其他监听器', () => {
  const state = createHealthState()
  const calls = []
  const offFirst = state.onTransition(() => calls.push('first'))
  state.onTransition(() => {
    throw new Error('listener boom')
  })
  state.onTransition(() => calls.push('third'))

  offFirst()
  offFirst() // 幂等
  assert.throws(() => state.onTransition('not-a-function'), TypeError)

  assert.doesNotThrow(() => state.markProbe('cognee', probeFail('L1'), 100))
  assert.deepEqual(calls, ['third'])
  assert.equal(state.getStatus().providers.cognee.status, 'down')
})

/* ================= 事件存储 ================= */

test('appendEvent：形状 {providerId,event,detail,at} 原样落盘/读回', async () => {
  const state = createHealthState()
  const returned = await state.appendEvent({
    providerId: 'tdai',
    event: 'check',
    detail: 'ok',
    at: 42,
  })
  assert.deepEqual(returned, { providerId: 'tdai', event: 'check', detail: 'ok', at: 42 })

  const events = await state.readEvents()
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { providerId: 'tdai', event: 'check', detail: 'ok', at: 42 })
})

test('事件日志：markProbe 记 probe 行，迁移记 down/recover 行，快照倒序', async () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 100)
  state.markProbe('cognee', probeFail('L2'), 200)
  state.markProbe('cognee', probeOk('L2'), 300)

  const events = await state.readEvents()
  assert.deepEqual(
    events.map((event) => event.event),
    ['probe', 'probe', 'down', 'probe', 'recover'],
  )
  assert.ok(events.every((event) => event.providerId === 'cognee'))
  assert.equal(events[0].layer, 'L1')
  assert.equal(events[0].ok, true)
  assert.equal(events[2].detail, 'L2 unreachable connect ECONNREFUSED 127.0.0.1')

  const snapshot = state.snapshot()
  assert.equal(snapshot.events.length, 5)
  assert.equal(snapshot.events[0].event, 'recover', 'snapshot.events 为倒序（最新在前）')
})

test('事件滚动：注入 maxEvents=3，append 5 条后文件与内存都只剩最后 3 条', async () => {
  await withTmpDir(async ({ eventsFile }) => {
    const state = createHealthState({ eventsFile, maxEvents: 3 })
    for (const at of [1, 2, 3, 4, 5]) {
      await state.appendEvent({ providerId: 'cognee', event: 'tick', detail: String(at), at })
    }

    const events = await state.readEvents()
    assert.deepEqual(
      events.map((event) => event.at),
      [3, 4, 5],
    )
    const lines = await readLines(eventsFile)
    assert.equal(lines.length, 3, 'append 超过 maxEvents 后重写文件截断')
    assert.equal(JSON.parse(lines[2]).at, 5)
  })
})

test('事件滚动：默认 200 条上限，append 205 条后文件只剩 200 行（最旧 5 条被丢弃）', async () => {
  await withTmpDir(async ({ eventsFile }) => {
    const state = createHealthState({ eventsFile })
    for (let at = 1; at <= 205; at += 1) {
      await state.appendEvent({ providerId: 'cognee', event: 'tick', detail: String(at), at })
    }

    const events = await state.readEvents()
    assert.equal(events.length, 200)
    assert.equal(events[0].at, 6)
    assert.equal(events[199].at, 205)

    const lines = await readLines(eventsFile)
    assert.equal(lines.length, 200)
  })
})

test('readEvents：新实例构造期从 events.jsonl 恢复历史（重启后日志不丢）', async () => {
  await withTmpDir(async ({ eventsFile }) => {
    const first = createHealthState({ eventsFile })
    await first.appendEvent({ providerId: 'cognee', event: 'check', detail: 'a', at: 10 })
    await first.appendEvent({ providerId: 'tdai', event: 'check', detail: 'b', at: 20 })

    const second = createHealthState({ eventsFile })
    const events = await second.readEvents()
    assert.equal(events.length, 2)
    assert.deepEqual(
      events.map((event) => event.at),
      [10, 20],
    )
    assert.equal(second.snapshot().events[0].at, 20)
  })
})

/* ================= state.json 存取 ================= */

test('state.json roundtrip：saveState 落盘 → 新实例构造即恢复状态', async () => {
  await withTmpDir(async ({ stateFile }) => {
    const first = createHealthState({ stateFile })
    first.markProbe('cognee', probeOk('L1'), 1000)
    first.markProbe('cognee', probeFail('L2', { code: 'server', detail: 'HTTP 500' }), 2000)

    assert.equal(await first.saveState(), true)
    const raw = JSON.parse(await readFile(stateFile, 'utf8'))
    assert.equal(raw.providers.cognee.status, 'down')
    assert.equal(raw.providers.cognee.layers.L2.code, 'server')

    const second = createHealthState({ stateFile })
    const status = second.getStatus()
    assert.equal(status.providers.cognee.status, 'down')
    assert.equal(status.providers.cognee.lastCheckAt, 2000)
    assert.equal(status.providers.cognee.lastOkAt, 1000)
    assert.equal(status.providers.cognee.layers.L1.ok, true)
    assert.equal(status.providers.cognee.layers.L2.ok, false)
    assert.equal(status.providers.cognee.layers.L3.ok, '—')
    assert.match(status.providers.cognee.lastError, /HTTP 500/)
    assert.equal(status.aggregate, 'down')
  })
})

test('loadState：显式重载返回 true；文件缺失/损坏不抛出、返回 false', async () => {
  await withTmpDir(async ({ stateFile }) => {
    const missing = createHealthState({ stateFile })
    assert.equal(await missing.loadState(), false)
    assert.deepEqual(missing.getStatus().providers, {})

    await writeFile(stateFile, '{ 这不是 JSON', 'utf8')
    const corrupt = createHealthState({ stateFile })
    assert.deepEqual(corrupt.getStatus().providers, {})
    assert.equal(await corrupt.loadState(), false)

    await writeFile(
      stateFile,
      JSON.stringify({
        version: 1,
        providers: {
          tdai: {
            status: 'down',
            lastCheckAt: 7,
            lastOkAt: null,
            lastError: 'auth: 401',
            layers: { L1: { ok: false, code: 'auth', at: 7, detail: '401' } },
          },
        },
      }),
      'utf8',
    )
    const reloaded = createHealthState({ stateFile })
    assert.equal(await reloaded.loadState(), true)
    const entry = reloaded.getStatus().providers.tdai
    assert.equal(entry.status, 'down')
    assert.equal(entry.layers.L1.code, 'auth')
    assert.equal(entry.layers.L2.ok, '—', '缺失分层补默认值')
    assert.equal(entry.layers.L3.ok, '—')
  })
})

test('saveState 写盘抛错不向上抛（父路径是普通文件），状态机降级内存态继续可用', async () => {
  await withTmpDir(async ({ dir }) => {
    const blocker = join(dir, 'blocker')
    await writeFile(blocker, 'not a directory', 'utf8')

    const state = createHealthState({
      stateFile: join(blocker, 'state.json'),
      eventsFile: join(blocker, 'events.jsonl'),
    })

    assert.equal(await state.saveState(), false)
    assert.equal(await state.loadState(), false)

    await assert.doesNotReject(async () => {
      state.markProbe('cognee', probeOk('L1'), 100)
      state.markDegraded('tdai', '部分异常')
      await state.appendEvent({ providerId: 'cognee', event: 'check', detail: '', at: 200 })
    })

    // 内存态仍然完整
    assert.equal(state.getStatus().providers.cognee.status, 'healthy')
    assert.equal(state.getStatus().providers.tdai.status, 'degraded')
    assert.equal(state.getStatus().aggregate, 'degraded')
    const events = await state.readEvents()
    assert.ok(events.length >= 1)
  })
})

test('纯内存态：不传 opts 时不落盘，saveState/loadState 返回 false，事件仍可用', async () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 100)
  await state.appendEvent({ providerId: 'cognee', event: 'check', detail: '', at: 200 })

  assert.equal(await state.saveState(), false)
  assert.equal(await state.loadState(), false)
  assert.equal((await state.readEvents()).length, 2)
  assert.equal(state.getStatus().providers.cognee.lastOkAt, 100)
})

/* ================= 形状与副本 ================= */

test('getStatus 返回副本：外部改写不污染内部状态', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 100)

  const status = state.getStatus()
  status.providers.cognee.status = 'down'
  status.providers.cognee.layers.L1.ok = false
  status.aggregate = 'down'
  status.providers.injected = { status: 'down' }

  const again = state.getStatus()
  assert.equal(again.providers.cognee.status, 'healthy')
  assert.equal(again.providers.cognee.layers.L1.ok, true)
  assert.equal(again.aggregate, 'healthy')
  assert.equal(again.providers.injected, undefined)
})

test('snapshot 形状：getStatus() 全量 + events', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'), 100)
  state.markProbe('cognee', probeFail('L2'), 200)

  const snapshot = state.snapshot()
  assert.deepEqual(Object.keys(snapshot).sort(), ['aggregate', 'events', 'providers'])
  assert.equal(snapshot.aggregate, 'down')
  assert.equal(snapshot.providers.cognee.status, 'down')
  assert.ok(Array.isArray(snapshot.events))
  assert.ok(snapshot.events.length > 0)
})

/* ================= no-session（未验证）判定（Ruling：spec §6.2 策略作废） ================= */

function probeNoSession(layer, extra = {}) {
  return {
    ok: false,
    code: 'no-session',
    layer,
    detail: '暂无活跃会话身份，打开任一会话后自动恢复',
    latencyMs: 1,
    ...extra,
  }
}

test('no-session：L2 no-session ⇒ degraded（不是 down），lastError 保留说明', async () => {
  await withTmpDir(async ({ stateFile, eventsFile }) => {
    const state = createHealthState({ stateFile, eventsFile })
    const { seen } = collectTransitions(state)
    state.markProbe('tdai', probeOk('L1'), 1000)
    state.markProbe('tdai', probeNoSession('L2'), 2000)
    const info = state.getStatus().providers.tdai
    assert.equal(info.status, 'degraded')
    assert.ok(info.lastError && info.lastError.includes('暂无活跃会话身份'))
    assert.equal(info.layers.L2.code, 'no-session')
    assert.equal(seen.at(-1).to, 'degraded')
    assert.equal(seen.at(-1).from, 'healthy')
    await state.saveState()
  })
})

test('no-session：全部层都 no-session ⇒ degraded；聚合与 down 的 provider 共存 ⇒ aggregate down', async () => {
  await withTmpDir(async ({ stateFile, eventsFile }) => {
    const state = createHealthState({ stateFile, eventsFile })
    state.markProbe('tdai', probeNoSession('L1'), 1000)
    state.markProbe('tdai', probeNoSession('L2'), 1100)
    assert.equal(state.getStatus().providers.tdai.status, 'degraded')
    state.markProbe('cognee', probeFail('L1', { code: 'unreachable' }), 1200)
    const status = state.getStatus()
    assert.equal(status.providers.tdai.status, 'degraded')
    assert.equal(status.providers.cognee.status, 'down')
    assert.equal(status.aggregate, 'down', '任一 provider down ⇒ 聚合 down')
    await state.saveState()
  })
})

test('no-session 恢复：同层成功 ⇒ healthy，且发 degraded → healthy 迁移事件', async () => {
  await withTmpDir(async ({ stateFile, eventsFile }) => {
    const state = createHealthState({ stateFile, eventsFile })
    const { seen } = collectTransitions(state)
    state.markProbe('tdai', probeOk('L1'), 1000)
    state.markProbe('tdai', probeNoSession('L2'), 1100)
    assert.equal(state.getStatus().providers.tdai.status, 'degraded')
    state.markProbe('tdai', probeOk('L2'), 2000)
    const info = state.getStatus().providers.tdai
    assert.equal(info.status, 'healthy')
    assert.equal(info.lastError, null)
    const last = seen.at(-1)
    assert.equal(last.from, 'degraded')
    assert.equal(last.to, 'healthy')
    assert.equal(last.providerId, 'tdai')
    await state.saveState() // 等挂起的异步写盘完成，避免 finally 里 rmdir 撞非空目录
  })
})

/* ================= markL3（M3-a L3 回读状态规则） ================= */

function l3Ok(extra = {}) {
  return { ok: true, code: 'confirmed', layer: 'L3', detail: '命中片段', latencyMs: 5, ...extra }
}

function l3Miss(extra = {}) {
  return { ok: false, code: 'miss', layer: 'L3', detail: '检索成功但未命中指纹', latencyMs: 5, ...extra }
}

test('markL3 confirmed：L1/L2 ok ⇒ healthy，L3 层更新为 ok:true', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeOk('L1'))
  state.markProbe('cognee', probeOk('L2'))
  state.markL3('cognee', l3Ok())
  const info = state.getStatus().providers.cognee
  assert.equal(info.status, 'healthy')
  assert.equal(info.layers.L3.ok, true)
  assert.equal(info.layers.L3.code, 'confirmed')
  assert.ok(info.layers.L3.at > 0)
  assert.equal(info.lastError, null)
})

test('markL3：cognee miss×2 ⇒ 仍 degraded（spec §6.1 修订：不再 2 连 miss ⇒ down）', () => {
  // 实测依据（T6）：cognee 对近重复对话做内容去重合并（"already indexed and will not be
  // embedded again"），相似对话的逐字指纹可能永远检索不到；down 只由 L1/L2 判定。
  const state = createHealthState()
  state.markL3('cognee', l3Miss())
  assert.equal(state.getStatus().providers.cognee.status, 'degraded', '单次 miss ⇒ degraded')
  state.markL3('cognee', l3Miss())
  const info = state.getStatus().providers.cognee
  assert.equal(info.status, 'degraded', 'miss 不再判 down')
  assert.match(info.lastError, /L3 未检索到/)
  state.markL3('cognee', l3Miss())
  state.markL3('cognee', l3Miss())
  assert.equal(state.getStatus().providers.cognee.status, 'degraded', '任意多次 miss 都只是 degraded')
})

test('markL3：confirmed / no-session 清零 streak（miss → confirmed → miss 只 degraded）', () => {
  const state = createHealthState()
  state.markL3('cognee', l3Miss())
  state.markL3('cognee', l3Ok())
  state.markL3('cognee', l3Miss())
  assert.equal(state.getStatus().providers.cognee.status, 'degraded', 'streak 已清零，不得 down')

  // no-session 不动层（保留上次 miss 的已知结果）、不改状态、不参与 streak
  const s2 = createHealthState()
  s2.markL3('cognee', l3Miss())
  s2.markL3('cognee', { ok: false, code: 'no-session', layer: 'L3', detail: '暂无会话身份' })
  const info2 = s2.getStatus().providers.cognee
  assert.equal(info2.layers.L3.ok, false, 'no-session 不覆盖上次已知结果（仍 miss）')
  assert.equal(info2.layers.L3.code, 'miss')
  assert.equal(info2.status, 'degraded', 'no-session 不改变状态')
  s2.markL3('cognee', l3Miss())
  assert.equal(s2.getStatus().providers.cognee.status, 'degraded', 'miss 序列仍只 degraded')
})

test('markL3：tdai 任何 miss ⇒ degraded；confirmed ⇒ healthy', () => {
  const state = createHealthState()
  state.markL3('tdai', l3Miss())
  assert.equal(state.getStatus().providers.tdai.status, 'degraded', 'tdai 单次 miss 即 degraded')
  state.markL3('tdai', l3Ok())
  assert.equal(state.getStatus().providers.tdai.status, 'healthy')
})

test('markL3：degraded → confirmed 触发 degraded→healthy 迁移事件（recover）', () => {
  const state = createHealthState()
  const seen = collectTransitions(state)
  state.markL3('tdai', l3Miss())
  state.markL3('tdai', l3Ok())
  const recover = seen.seen.filter((t) => t.to === 'healthy')
  assert.equal(recover.length, 1, 'degraded → healthy 触发一次迁移')
  assert.equal(recover[0].from, 'degraded')
  seen.off()
})

test('markL3：L1/L2 down 时 L3 结果照常记录但不改变 down', () => {
  const state = createHealthState()
  state.markProbe('cognee', probeFail('L1'))
  state.markProbe('cognee', probeFail('L2'))
  assert.equal(state.getStatus().providers.cognee.status, 'down')
  state.markL3('cognee', l3Ok())
  const info = state.getStatus().providers.cognee
  assert.equal(info.status, 'down', 'L3 confirmed 不覆盖 L1/L2 的 down')
  assert.equal(info.layers.L3.code, 'confirmed', '但 L3 结果照常记录')
  state.markL3('cognee', l3Miss())
  state.markL3('cognee', l3Miss())
  assert.equal(state.getStatus().providers.cognee.status, 'down', 'L3 miss 不改变 L1/L2 的 down')
})

test('markL3：L3 只能到 degraded，markProbe L1/L2 结论正常覆盖回 healthy', () => {
  const state = createHealthState()
  state.markL3('cognee', l3Miss())
  state.markL3('cognee', l3Miss())
  assert.equal(state.getStatus().providers.cognee.status, 'degraded')
  state.markProbe('cognee', probeOk('L1'))
  state.markProbe('cognee', probeOk('L2'))
  assert.equal(state.getStatus().providers.cognee.status, 'healthy', 'markProbe 以 L1/L2 结论覆盖')
})

test('markL3：L1/L2 healthy 时单次 confirmed（healthy→healthy）不触发迁移事件', () => {
  const state = createHealthState()
  const seen = collectTransitions(state)
  state.markL3('tdai', l3Ok())
  assert.equal(seen.seen.length, 0, 'healthy→healthy 无迁移')
  seen.off()
})

test('markL3：L3 结果进观测日志（event l3, layer L3），state.json 持久化 L3 层', async () => {
  await withTmpDir(async ({ stateFile, eventsFile }) => {
    const state = createHealthState({ stateFile, eventsFile })
    state.markL3('tdai', l3Ok())
    await state.saveState()
    const events = await state.readEvents()
    const l3Event = events.filter((e) => e.layer === 'L3').pop()
    assert.ok(l3Event, 'L3 结果应有观测日志')
    assert.equal(l3Event.event, 'l3')
    assert.equal(l3Event.code, 'confirmed')

    const restored = createHealthState({ stateFile, eventsFile })
    const info = restored.getStatus().providers.tdai
    assert.equal(info.layers.L3.code, 'confirmed', '重启后 L3 层可恢复')
  })
})

test('markL3：server 失败×2（L1/L2 healthy）⇒ degraded 非 down，streak 不变', () => {
  const state = createHealthState()
  const serverFail = { ok: false, code: 'server', layer: 'L3', detail: 'http 500，信封无效' }
  state.markL3('cognee', serverFail)
  assert.equal(state.getStatus().providers.cognee.status, 'degraded')
  state.markL3('cognee', serverFail)
  const info = state.getStatus().providers.cognee
  assert.equal(info.status, 'degraded', '服务故障类失败不得以写入丢失语义判 down')
  assert.match(info.lastError, /L3 回读失败/)
  // streak 未被推进：紧接着一次 miss 仍只 degraded
  state.markL3('cognee', l3Miss())
  assert.equal(state.getStatus().providers.cognee.status, 'degraded', 'streak=1（非 3）⇒ degraded')
})

test('markL3：miss → server → miss ⇒ 仍 degraded（§6.1 修订：L3 不判 down；streak 只观测不触发）', () => {
  const state = createHealthState()
  state.markL3('cognee', l3Miss())
  assert.equal(state.getStatus().providers.cognee.status, 'degraded')
  state.markL3('cognee', { ok: false, code: 'unreachable', layer: 'L3', detail: 'connect ECONNREFUSED' })
  const mid = state.getStatus().providers.cognee
  assert.equal(mid.status, 'degraded', 'server 段仍 degraded')
  assert.match(mid.lastError, /L3 回读失败/, 'lastError 保留服务故障原文语义')
  state.markL3('cognee', l3Miss())
  const info = state.getStatus().providers.cognee
  assert.equal(info.status, 'degraded', 'L3 任意 miss 序列都只 degraded（down 只由 L1/L2 判定）')
  assert.match(info.lastError, /L3 未检索到/)
})

test('markL3：confirmed 后再来 no-session ⇒ L3 层保持 confirmed 不被覆盖（只记观测事件）', async () => {
  await withTmpDir(async ({ stateFile, eventsFile }) => {
    const state = createHealthState({ stateFile, eventsFile })
    state.markL3('tdai', l3Ok())
    assert.equal(state.getStatus().providers.tdai.layers.L3.code, 'confirmed')
    const before = state.getStatus().providers.tdai.layers.L3
    state.markL3('tdai', { ok: false, code: 'no-session', layer: 'L3', detail: '暂无活跃会话身份，打开任一会话后自动恢复' })
    const after = state.getStatus().providers.tdai.layers.L3
    assert.deepEqual({ ok: after.ok, code: after.code, at: after.at, detail: after.detail },
      { ok: before.ok, code: before.code, at: before.at, detail: before.detail },
      'no-session 无新信息，层保持已知真相（confirmed 保持绿）')
    const events = await state.readEvents()
    const noSessionEvents = events.filter((e) => e.layer === 'L3' && e.code === 'no-session')
    assert.equal(noSessionEvents.length, 1, '观测事件已记录（可追溯为何未验证）')
    assert.ok(noSessionEvents[0].detail.includes('暂无活跃会话身份'))
  })
})

test('markL3：初始状态收到 no-session ⇒ L3 保持 —，状态不变', () => {
  const state = createHealthState()
  state.markL3('tdai', { ok: false, code: 'no-session', layer: 'L3', detail: '暂无活跃会话身份' })
  const info = state.getStatus().providers.tdai
  assert.equal(info.layers.L3.ok, '—')
  assert.equal(info.layers.L3.code, null, '层不写 no-session 值')
  assert.equal(info.status, 'healthy')
  assert.equal(info.lastError, null)
})

test('markL3：unsupported（provider 无 verifyLastWrite）⇒ L3 保持 —、不置 degraded、不写 lastError', async () => {
  await withTmpDir(async ({ stateFile, eventsFile }) => {
    const state = createHealthState({ stateFile, eventsFile })
    // L1/L2 均 healthy，作为「状态不该被 unsupported 拉低」的基线
    state.markProbe('cognee', probeOk('L1'))
    state.markProbe('cognee', probeOk('L2'))
    const before = state.getStatus().providers.cognee.layers.L3
    assert.equal(before.ok, '—', '基线：L3 未验证')

    state.markL3('cognee', {
      ok: '—',
      code: 'unsupported',
      layer: 'L3',
      detail: '适配器未实现 verifyLastWrite',
    })

    const info = state.getStatus().providers.cognee
    const after = info.layers.L3
    assert.deepEqual(
      { ok: after.ok, code: after.code, at: after.at, detail: after.detail },
      { ok: before.ok, code: before.code, at: before.at, detail: before.detail },
      'unsupported 无新信息，L3 四字段保持不变（仍 —）'
    )
    assert.equal(info.status, 'healthy', 'unsupported 不得把状态置 degraded（L1/L2 仍 healthy）')
    assert.equal(info.lastError, null, 'unsupported 不得被写成「L3 回读失败」')

    const events = await state.readEvents()
    const unsupportedEvents = events.filter((e) => e.layer === 'L3' && e.code === 'unsupported')
    assert.equal(unsupportedEvents.length, 1, '观测事件已记录（可追溯为何未验证）')
    assert.ok(
      unsupportedEvents[0].detail.includes('暂不支持 L3 回读'),
      '事件 detail 说明此 provider 暂不支持 L3 回读'
    )
  })
})

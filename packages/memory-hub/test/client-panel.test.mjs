/**
 * 面板配置表单交互测试（fix round 3）：草稿 + 显式「保存」按钮。
 *
 * 用 test/helpers/client-harness.mjs 渲染**真 client.js**，断言交互契约：
 * - 输入不再失焦自动保存（输入框没有 onBlur）；
 * - 改输入/改频率档都只改草稿、不发请求；
 * - 点保存才一次性 POST 该卡片的 diff（cognee 走 body.cognee，tdai 走 hub.providers.tdai）；
 * - 成功后按钮短暂显示「已保存 ✓」并回到 disabled；失败 toast 且可重试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { mountPanel } from './helpers/client-harness.mjs'

const SAVE = 'mhy-btn-save'

/** DOM 桩里递归取文案（toast 是 body > box > item 两层）。 */
const domText = (node) => [node.textContent, ...(node.children ?? []).map(domText)].join(' ')

const saveButtons = (h) => h.byClass(SAVE)
const cogneeSave = (h) => saveButtons(h)[0]
const tdaiSave = (h) => saveButtons(h)[1]
const configPosts = (h) => h.requests.filter((r) => r.method === 'POST' && r.path === '/config')

/** 按 className 精确取输入框（同一卡内字段顺序稳定，这里用类名/边界避免脆弱索引）。 */
function inputsOf(h, { card, kind }) {
  const all = h.inputs()
  const cognee = all.slice(0, 3)
  const tdai = all.slice(3)
  return card === 'cognee' ? cognee : tdai
}

function inputBy(h, className, index = 0) {
  return h.inputs().filter((n) => String(n.props.className ?? '').split(/\s+/).includes(className))[index]
}

test('面板表单：无改动时两颗保存按钮都 disabled，且输入框一概没有 onBlur（不再失焦保存）', async () => {
  const h = await mountPanel()
  try {
    const buttons = saveButtons(h)
    assert.equal(buttons.length, 2, '每张卡片一个保存按钮')
    for (const button of buttons) {
      assert.equal(button.props.disabled, true, '无改动时 disabled')
      assert.equal(h.textOf(button), '保存')
    }
    const inputs = h.inputs()
    assert.equal(inputs.length, 6, 'cognee 3 + tdai 3（地址/服务ID + API Key）')
    for (const input of inputs) {
      assert.ok(!('onBlur' in input.props), `输入框 ${input.props.className} 不应再有 onBlur 自动保存`)
    }
    assert.equal(configPosts(h).length, 0, '挂载期不应有任何 POST /config')
  } finally {
    h.dispose()
  }
})

test('tdai 卡：改地址只改草稿不发请求；点保存一次 POST 合并 diff，成功显示「已保存 ✓」再回退', async () => {
  const h = await mountPanel()
  try {
    const before = configPosts(h).length
    await h.type(inputBy(h, 'mhy-inline-main'), 'http://127.0.0.1:9999')
    assert.equal(configPosts(h).length, before, '改输入不触发保存请求')
    assert.equal(tdaiSave(h).props.disabled, false, '有改动后按钮可用')
    assert.equal(cogneeSave(h).props.disabled, true, '另一张卡片不受影响')

    await h.click(tdaiSave(h))
    const posts = configPosts(h)
    assert.equal(posts.length, before + 1, '一次点击只发一次 POST /config')
    assert.deepEqual(posts.at(-1).body, { hub: { providers: { tdai: { baseUrl: 'http://127.0.0.1:9999' } } } })
    assert.equal(h.textOf(tdaiSave(h)), '已保存 ✓')
    assert.equal(tdaiSave(h).props.disabled, true, '保存后回到 disabled')

    await h.advance(1500)
    assert.equal(h.textOf(tdaiSave(h)), '保存', '1.5s 后按钮文字回退')
  } finally {
    h.dispose()
  }
})

test('tdai 卡：频率档并入保存——下拉只改草稿，保存时才随 hub PATCH 提交', async () => {
  const h = await mountPanel()
  try {
    const before = configPosts(h).length
    const selectButtons = h.byClass('mhy-select-btn')
    assert.equal(selectButtons.length, 2)
    await h.click(selectButtons[1]) // tdai 卡的下拉
    const option = h.byClass('mhy-select-item').find((item) => h.textOf(item).includes('省电'))
    assert.ok(option, '下拉里应有「省电」档')
    await h.click(option)

    assert.equal(configPosts(h).length, before, '换档不立刻提交')
    assert.equal(tdaiSave(h).props.disabled, false, '换档让保存按钮变脏')

    await h.click(tdaiSave(h))
    assert.deepEqual(configPosts(h).at(-1).body, { hub: { providers: { tdai: { tier: 'eco' } } } })
  } finally {
    h.dispose()
  }
})

test('cognee 卡：字段 + API Key 一次保存走 body.cognee（key 非空才带，不夹带 hub 段）', async () => {
  const h = await mountPanel()
  try {
    const [baseUrlInput, datasetInput, apiKeyInput] = inputsOf(h, { card: 'cognee' })
    await h.type(datasetInput, 'dsh-next')
    await h.type(apiKeyInput, '  sk-cognee-new  ')
    assert.equal(cogneeSave(h).props.disabled, false)

    await h.click(cogneeSave(h))
    const body = configPosts(h).at(-1).body
    assert.deepEqual(body, { cognee: { datasetName: 'dsh-next', apiKey: 'sk-cognee-new' } })
    assert.equal(body.hub, undefined, '未改频率档就不发 hub 段')
    assert.equal(baseUrlInput.props.value, 'http://localhost:8000', '未改的字段不进 diff')
    // 明文不留在输入框
    assert.equal(inputBy(h, 'mhy-input', 2).props.value, '')
  } finally {
    h.dispose()
  }
})

test('cognee 卡：只改频率档 ⇒ 只发 hub 段（tier），不带 cognee 连接段', async () => {
  const h = await mountPanel()
  try {
    await h.click(h.byClass('mhy-select-btn')[0]) // cognee 卡的下拉
    const option = h.byClass('mhy-select-item').find((item) => h.textOf(item) === '关闭')
    await h.click(option)

    await h.click(cogneeSave(h))
    assert.deepEqual(configPosts(h).at(-1).body, { hub: { providers: { cognee: { tier: 'off' } } } })
  } finally {
    h.dispose()
  }
})

test('保存失败：toast 提示「配置保存失败」，按钮回到可重试状态（草稿不丢）', async () => {
  const h = await mountPanel({ failSave: true })
  try {
    await h.type(inputBy(h, 'mhy-inline-main'), 'http://127.0.0.1:9998')
    await h.click(tdaiSave(h))
    const toast = domText(h.document.body)
    assert.match(toast, /配置保存失败/, '失败要有可见 toast')
    assert.equal(h.textOf(tdaiSave(h)), '保存', '失败不改按钮文字')
    assert.equal(tdaiSave(h).props.disabled, false, '草稿还在，允许重试')
    assert.equal(inputBy(h, 'mhy-inline-main').props.value, 'http://127.0.0.1:9998', '失败不丢用户输入')
  } finally {
    h.dispose()
  }
})

test('tdai 卡：API Key「清除」按钮 = 显式清空入口（保存时 POST apiKey:\'\'，重新输入撤销）', async () => {
  const h = await mountPanel()
  try {
    const clearButton = h.byClass('mhy-btn').find((n) => h.textOf(n) === '清除')
    assert.ok(clearButton, 'tdai 卡 apiKey 旁应有「清除」按钮')

    // 空输入 + 未点清除 ⇒ 保存 disabled（空 = 不改，现状不变）
    assert.equal(tdaiSave(h).props.disabled, true, '未点清除时空输入不算改动')

    // 点清除 ⇒ 本轮保存携带显式清空标记
    await h.click(clearButton)
    assert.equal(tdaiSave(h).props.disabled, false, '点了清除后保存按钮变脏')
    await h.click(tdaiSave(h))
    assert.deepEqual(configPosts(h).at(-1).body, { hub: { providers: { tdai: { apiKey: '' } } } },
      '保存时空串 apiKey 即服务端清空语义（已有服务端测试覆盖）')

    // 清空意图已提交：输入框回到空占位符，按钮回 disabled
    await h.advance(1500)
    const tdaiInputs = inputsOf(h, { card: 'tdai' })
    assert.equal(tdaiInputs.at(-1).props.value, '', '保存成功后输入框清空回占位符')

    // 重新输入撤销清空意图：只带新 key，不带空串
    const before = configPosts(h).length
    await h.click(clearButton)
    await h.type(tdaiInputs.at(-1), 'sk-replacement-key')
    await h.click(tdaiSave(h))
    assert.equal(configPosts(h).length, before + 1)
    assert.deepEqual(configPosts(h).at(-1).body, { hub: { providers: { tdai: { apiKey: 'sk-replacement-key' } } } },
      '重新输入即撤销清空意图，POST 新 key 而非空串')
  } finally {
    h.dispose()
  }
})

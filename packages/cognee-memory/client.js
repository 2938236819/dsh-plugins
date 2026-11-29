/**
 * @wfm-cn/dsh-cognee-memory —— 客户端半部（往 **DSH 设置页** 里加一张「Cognee 记忆」卡片）。
 *
 * 格式与 DSH 内置客户端插件一致：`__ModuleLoader__` 懒 CJS，**不需要构建步骤**。
 *
 * 数据全部走宿主半部已有的路由（`index.js` 里的 webServer）：
 *   GET  /cognee-memory/config   当前生效配置 + key 状态
 *   POST /cognee-memory/config   保存（写 ~/.dsh/cognee-memory.json，即时生效，无需重启）
 */
window.__ModuleLoader__.load({
  id: 'cognee-memory',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var CONFIG_URL = '/cognee-memory/config'

    var COLORS = {
      text: 'rgba(237,236,234,0.92)',
      sub: 'rgba(237,236,234,0.55)',
      faint: 'rgba(237,236,234,0.35)',
      border: 'rgba(237,236,234,0.14)',
      bg: 'rgba(237,236,234,0.04)',
      accent: '#8F74E0',
      danger: '#E5484D',
      ok: '#22C55E',
    }

    var S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 18, color: COLORS.text, fontSize: 13 },
      header: { display: 'flex', flexDirection: 'column', gap: 4 },
      title: { fontSize: 15, fontWeight: 600 },
      desc: { color: COLORS.sub, fontSize: 12, lineHeight: 1.6 },
      card: { border: '1px solid ' + COLORS.border, borderRadius: 12, padding: 16, display: 'flex', flexDirection: 'column', gap: 14, background: COLORS.bg },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 },
      rowStack: { display: 'flex', flexDirection: 'column', gap: 6 },
      label: { fontSize: 13 },
      hint: { fontSize: 11, color: COLORS.faint },
      input: {
        background: 'rgba(0,0,0,0.35)',
        border: '1px solid ' + COLORS.border,
        borderRadius: 8,
        color: COLORS.text,
        padding: '6px 10px',
        fontSize: 12,
        minWidth: 180,
        outline: 'none',
      },
      select: {
        background: 'rgba(0,0,0,0.35)',
        border: '1px solid ' + COLORS.border,
        borderRadius: 8,
        color: COLORS.text,
        padding: '6px 10px',
        fontSize: 12,
      },
      toggleOn: { background: COLORS.accent, color: '#fff', border: 'none', borderRadius: 999, padding: '5px 14px', fontSize: 12, cursor: 'pointer' },
      toggleOff: { background: 'transparent', color: COLORS.sub, border: '1px solid ' + COLORS.border, borderRadius: 999, padding: '5px 14px', fontSize: 12, cursor: 'pointer' },
      button: { background: COLORS.accent, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 16px', fontSize: 13, cursor: 'pointer' },
      buttonGhost: { background: 'transparent', color: COLORS.sub, border: '1px solid ' + COLORS.border, borderRadius: 8, padding: '8px 16px', fontSize: 13, cursor: 'pointer' },
      badge: { fontSize: 11, padding: '2px 8px', borderRadius: 999, border: '1px solid ' + COLORS.border, color: COLORS.sub },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 11, color: COLORS.faint, wordBreak: 'break-all' },
      error: { color: COLORS.danger, fontSize: 12 },
      ok: { color: COLORS.ok, fontSize: 12 },
    }

    function readJson(url, init) {
      return fetch(url, init || { cache: 'no-store' }).then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error((data && (data.error || data.detail)) || 'HTTP ' + res.status)
          return data
        })
      })
    }

    function Toggle(props) {
      return h(
        'button',
        {
          type: 'button',
          style: props.on ? S.toggleOn : S.toggleOff,
          onClick: function () {
            props.onChange(!props.on)
          },
        },
        props.on ? '已开启' : '已关闭',
      )
    }

    function Row(props) {
      return h(
        'div',
        { style: S.row },
        h(
          'div',
          { style: S.rowStack },
          h('span', { style: S.label }, props.label),
          props.hint ? h('span', { style: S.hint }, props.hint) : null,
        ),
        props.children,
      )
    }

    function SettingsPage() {
      var dataState = React.useState(null)
      var data = dataState[0]
      var setData = dataState[1]

      var formState = React.useState(null)
      var form = formState[0]
      var setForm = formState[1]

      var busyState = React.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]

      var msgState = React.useState({ kind: '', text: '' })
      var msg = msgState[0]
      var setMsg = msgState[1]

      function load() {
        readJson(CONFIG_URL)
          .then(function (payload) {
            setData(payload)
            setForm(payload.settings)
          })
          .catch(function (error) {
            setMsg({ kind: 'error', text: '读取配置失败：' + String(error.message || error) })
          })
      }

      React.useEffect(function () {
        load()
      }, [])

      function patch(key, value) {
        setForm(function (prev) {
          var next = Object.assign({}, prev)
          next[key] = value
          return next
        })
      }

      function save() {
        setBusy(true)
        setMsg({ kind: '', text: '' })
        readJson(CONFIG_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(form),
        })
          .then(function (payload) {
            setData(payload)
            setForm(payload.settings)
            setMsg({ kind: 'ok', text: '已保存并即时生效（无需重启）' })
          })
          .catch(function (error) {
            setMsg({ kind: 'error', text: '保存失败：' + String(error.message || error) })
          })
          .finally(function () {
            setBusy(false)
          })
      }

      if (!form) {
        return h('div', { style: S.wrap }, h('div', { style: S.desc }, '正在读取 Cognee 配置…'))
      }

      var hasKey = Boolean(data && data.hasApiKey)

      return h(
        'div',
        { style: S.wrap },
        h(
          'div',
          { style: S.header },
          h('span', { style: S.title }, 'Cognee 记忆'),
          h(
            'span',
            { style: S.desc },
            '本地知识库的记忆层：每轮自动检索注入（召回）、对话结束后写回数据集（捕获），并提供 cognee_search / cognee_remember / cognee_cognify 三个工具。',
          ),
        ),

        // 连接状态
        h(
          'div',
          { style: S.card },
          h(
            Row,
            { label: 'API Key', hint: hasKey ? '已配置：' + data.apiKeyHint : '未配置，去 ' + data.paths.credentialFile + ' 写入' },
            h('span', { style: hasKey ? S.ok : S.error }, hasKey ? '就绪' : '缺失'),
          ),
          h(
            Row,
            { label: '配置文件', hint: data.paths.settingsFile },
            h('button', { type: 'button', style: S.buttonGhost, onClick: load }, '重新读取'),
          ),
        ),

        // 开关
        h(
          'div',
          { style: S.card },
          h(Row, { label: '自动召回', hint: '每轮对话前检索并注入上下文（超时 ' + form.timeoutMs + 'ms 就跳过）' },
            h(Toggle, { on: form.autoRecall, onChange: function (v) { patch('autoRecall', v) } })),
          h(Row, { label: '自动捕获', hint: '每轮结束后把用户消息 + 本轮最终回答写回数据集' },
            h(Toggle, { on: form.autoCapture, onChange: function (v) { patch('autoCapture', v) } })),
          h(Row, { label: '自动建图', hint: 'add 之后按冷却时间后台 cognify（不建图就搜不到）' },
            h(Toggle, { on: form.autoCognify, onChange: function (v) { patch('autoCognify', v) } })),
        ),

        // 参数
        h(
          'div',
          { style: S.card },
          h(Row, { label: '服务地址' },
            h('input', {
              style: S.input,
              value: form.baseUrl,
              onChange: function (e) { patch('baseUrl', e.target.value) },
            })),
          h(Row, { label: '数据集名', hint: '写入和检索都围绕这个数据集' },
            h('input', {
              style: S.input,
              value: form.datasetName,
              onChange: function (e) { patch('datasetName', e.target.value) },
            })),
          h(Row, { label: '检索方式', hint: 'CHUNKS 纯向量最快；GRAPH_COMPLETION 走 LLM，慢' },
            h(
              'select',
              {
                style: S.select,
                value: form.searchType,
                onChange: function (e) { patch('searchType', e.target.value) },
              },
              (data.searchTypes || ['CHUNKS']).map(function (type) {
                return h('option', { key: type, value: type }, type)
              }),
            )),
          h(Row, { label: '召回条数', hint: '每次最多注入几条' },
            h('input', {
              style: S.input,
              type: 'number',
              min: 1,
              max: 20,
              value: form.topK,
              onChange: function (e) { patch('topK', Number(e.target.value)) },
            })),
          h(Row, { label: '注入字数上限', hint: '召回内容超过这个长度会截断' },
            h('input', {
              style: S.input,
              type: 'number',
              min: 100,
              max: 4000,
              step: 50,
              value: form.maxChars,
              onChange: function (e) { patch('maxChars', Number(e.target.value)) },
            })),
          h(Row, { label: '召回超时 (ms)', hint: '超时就不注入，不阻塞对话' },
            h('input', {
              style: S.input,
              type: 'number',
              min: 500,
              max: 60000,
              step: 500,
              value: form.timeoutMs,
              onChange: function (e) { patch('timeoutMs', Number(e.target.value)) },
            })),
          h(Row, { label: '建图冷却 (ms)', hint: '两次自动 cognify 的最小间隔，默认 5 分钟' },
            h('input', {
              style: S.input,
              type: 'number',
              min: 60000,
              step: 60000,
              value: form.cognifyCooldownMs,
              onChange: function (e) { patch('cognifyCooldownMs', Number(e.target.value)) },
            })),
        ),

        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 12 } },
          h('button', { type: 'button', style: S.button, onClick: save, disabled: busy }, busy ? '保存中…' : '保存'),
          h('button', { type: 'button', style: S.buttonGhost, onClick: load, disabled: busy }, '撤销修改'),
          msg.text ? h('span', { style: msg.kind === 'error' ? S.error : S.ok }, msg.text) : null,
        ),

        h(
          'span',
          { style: S.mono },
          '配置写入 ' + data.paths.settingsFile + '，优先级高于 bundle 默认值；改完立即生效，不需要重启 DSH。',
        ),
      )
    }

    function apply(ctx) {
      window.__DSH_COGNEE_MEMORY_CLIENT__ = true
      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register(
          {
            name: 'settings.section',
            id: 'cognee-memory',
            order: 26,
            label: function () {
              return 'Cognee 记忆'
            },
          },
          SettingsPage,
        )
      })
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})

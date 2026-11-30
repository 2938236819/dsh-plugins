/**
 * @wfm-cn/dsh-memory-hub —— 客户端半部（连接器面板）。
 *
 * 形态照 @wfm-cn/dsh-mcp-connectors 的 client.js：
 *   - `window.__ModuleLoader__.load({ id, factory })` 注册，React 由宿主 require('react') 注入；
 *   - factory 返回 `{ inject: ['slots', 'locale'], apply(ctx) }`；
 *   - apply 里用 `ctx.effect` + `ctx.slots.inject` 注册两个槽位：
 *       `sidebar.panellist`（左侧栏图标，id / order / locale 见下）与
 *       `main`（中央面板页，key = PANEL_ID）。
 *
 * 功能：cognee / tdai 健康卡片（L1/L2/L3 明细 + 立即体检）、频率档与启用配置、
 *       观测日志流、图标徽标（聚合状态圆点）、状态迁移 toast（右下角，挂 document.body）。
 * 数据：宿主路由 /memory-hub/status（轻量）、/status/detail（全量+events 倒序）、
 *       /check（深检）、/config（GET/POST，深合并）；客户端只做形状防御，字段缺失显示 "—"。
 */
window.__ModuleLoader__.load({
  id: '@wfm-cn/dsh-memory-hub',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef, useCallback } = React
    const h = React.createElement

    /** 面板标识：侧栏图标 id 与 main 面板 key 共用同一个值。 */
    const PANEL_ID = 'memory-hub'
    /** locale 命名空间：`ctx.locale.register(NS, DICTS)` 用它注册，注册项上的 locale 也用它。 */
    const NS = 'memory-hub'
    /** 宿主路由前缀。 */
    const API_BASE = '/memory-hub'

    /** 本包文案字典：t(key, params) 里按当前语言取，缺 key 回退 key 本身；{name} 占位替换。 */
    const DICTS = {
      zh: {
        panelTitle: '记忆',
        panelDesc: 'cognee / tdai 两套记忆的分层健康观测：探针明细、体检、频率档与事件日志。',
        aggregateLabel: '聚合状态',
        aggregateHealthy: '正常',
        aggregateDegraded: '部分异常',
        aggregateDown: '失联',
        offline: '离线',
        providerCognee: 'Cognee 记忆库',
        providerTdai: 'TencentDB Agent Memory',
        statusHealthy: '正常',
        statusDegraded: '部分异常',
        statusDown: '失联',
        statusUnknown: '未知',
        checkNow: '立即体检',
        checking: '体检中…',
        checkFailed: '体检请求失败',
        lastCheck: '最近检查',
        lastOk: '最近成功',
        lastError: '最近错误',
        none: '—',
        enabled: '启用',
        tier: '探测频率',
        tierOff: '关闭',
        tierEco: '省电（30 分钟）',
        tierStandard: '标准（10 分钟）',
        tierFrequent: '频繁（5 分钟）',
        saveButton: '保存',
        saveButtonSaving: '保存中…',
        saveButtonSaved: '已保存 ✓',
        tdaiBaseUrl: '服务地址',
        tdaiServiceId: '服务 ID',
        tdaiAddressLabel: '服务地址（含服务 ID）',
        tdaiBaseUrlPlaceholder: 'http://localhost:8096',
        tdaiServiceIdPlaceholder: '服务 ID',
        tdaiApiKeyLabel: 'API Key（可选）',
        tdaiApiKeyPlaceholder: '留空则不发送鉴权头',
        tdaiApiKeyHint: '头格式按 Bearer 约定（Authorization: Bearer <key>）；tdai proxy 目前不强制鉴权，若其实际鉴权方案不同需调整。',
        tdaiApiKeyClear: '清除',
        tdaiApiKeyClearHint: '点击「清除」将在保存时清空已存的 API Key（保存后不再发送鉴权头）。',
        tdaiSessionHint: '探针身份自动取自活跃会话，无需配置。',
        configSaveFailed: '配置保存失败',
        cogneeBaseUrl: '服务地址',
        cogneeDataset: '数据集（dataset）',
        cogneeApiKey: 'API Key',
        cogneeEditableHint: '点「保存」后自动热生效，无需重启。',
        eventsTitle: '观测日志',
        eventsEmpty: '暂无观测事件。探针运行或点击「立即体检」后，这里会出现分层探测记录。',
        saved: '已保存',
        justNow: '刚刚',
        minAgo: '{n} 分钟前',
        toastDown: '记忆「{name}」失联（已确认）',
        toastRecovered: '记忆「{name}」已恢复',
        toastDegraded: '记忆「{name}」部分异常',
        l3Confirmed: '已确认落库',
        l3Miss: '未检索到',
        l3Idle: '未启用',
        l3NoSession: '未启用（无会话身份）',
        l3Hint: 'L3：写入内容回读验证——证明记忆不只是服务活着，而是真的落库了。',
      },
      en: {
        panelTitle: 'Memory',
        panelDesc: 'Layered health observability for the cognee / tdai memories: probe detail, checks, tiers and events.',
        aggregateLabel: 'Aggregate',
        aggregateHealthy: 'Healthy',
        aggregateDegraded: 'Degraded',
        aggregateDown: 'Down',
        offline: 'Offline',
        providerCognee: 'Cognee memory',
        providerTdai: 'TencentDB Agent Memory',
        statusHealthy: 'Healthy',
        statusDegraded: 'Degraded',
        statusDown: 'Down',
        statusUnknown: 'Unknown',
        checkNow: 'Check now',
        checking: 'Checking…',
        checkFailed: 'Check request failed',
        lastCheck: 'Last check',
        lastOk: 'Last OK',
        lastError: 'Last error',
        none: '—',
        enabled: 'Enabled',
        tier: 'Probe tier',
        tierOff: 'Off',
        tierEco: 'Eco (30 min)',
        tierStandard: 'Standard (10 min)',
        tierFrequent: 'Frequent (5 min)',
        saveButton: 'Save',
        saveButtonSaving: 'Saving…',
        saveButtonSaved: 'Saved ✓',
        tdaiBaseUrl: 'Base URL',
        tdaiServiceId: 'Service ID',
        tdaiAddressLabel: 'Base URL (with service ID)',
        tdaiBaseUrlPlaceholder: 'http://localhost:8096',
        tdaiServiceIdPlaceholder: 'Service ID',
        tdaiApiKeyLabel: 'API Key (optional)',
        tdaiApiKeyPlaceholder: 'Leave empty to send no auth header',
        tdaiApiKeyHint: 'Sent as `Authorization: Bearer <key>`; the tdai proxy does not enforce auth yet — adjust if its real auth scheme differs.',
        tdaiApiKeyClear: 'Clear',
        tdaiApiKeyClearHint: 'Click "Clear" to erase the stored API key on save (no auth header is sent afterwards).',
        tdaiSessionHint: 'Probe identity comes from the active session automatically; nothing to configure.',
        configSaveFailed: 'Failed to save config',
        cogneeBaseUrl: 'Base URL',
        cogneeDataset: 'Dataset',
        cogneeApiKey: 'API Key',
        cogneeEditableHint: 'Saved changes apply via hot reload — no restart needed.',
        eventsTitle: 'Event log',
        eventsEmpty: 'No events yet. Probes or a manual check will show layered results here.',
        saved: 'Saved',
        justNow: 'just now',
        minAgo: '{n} min ago',
        toastDown: 'Memory "{name}" lost (confirmed)',
        toastRecovered: 'Memory "{name}" recovered',
        toastDegraded: 'Memory "{name}" degraded',
        l3Confirmed: 'Write confirmed',
        l3Miss: 'Not retrieved',
        l3Idle: 'Not enabled',
        l3NoSession: 'Not enabled (no session identity)',
        l3Hint: 'L3: reads back what was written — proof the memory actually landed, not just that the service is up.',
      },
    }

    /* ================= 主题对比度守卫 =================
     * 策略照搬 mcp-connectors：插件文字按所在表面实际亮度自动取近白/近黑；
     * 语义色达标(≥4.5:1)时保留原色，否则自动色兜底。变量前缀 --mhy-。
     * 表面 → 变量：--mhy-fg-<s> / -fg2- / -fg3- / -line- / -line2- / -<sem>-<s>。 */

    /** 解析浏览器计算样式 / 十六进制颜色；非颜色返回 null。 */
    function parseCssColor(input) {
      if (typeof input !== 'string') return null
      const s = input.trim().toLowerCase()
      const hex = s.match(/^#([0-9a-f]{3,8})$/)
      if (hex) {
        const v = hex[1]
        if (v.length === 3 || v.length === 4) {
          const [r, g, b, a = 'f'] = v.split('')
          return [parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16), parseInt(a + a, 16) / 255]
        }
        if (v.length === 6 || v.length === 8) {
          return [
            parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16),
            v.length === 8 ? parseInt(v.slice(6, 8), 16) / 255 : 1,
          ]
        }
        return null
      }
      const m = s.match(/^rgba?\(([^)]+)\)$/)
      if (!m) return null
      const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
      if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return null
      return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1]
    }

    /** WCAG 相对亮度（0~1）。 */
    function relLuminance(rgb) {
      const lin = (ch) => {
        const c = ch / 255
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2])
    }

    /** WCAG 对比度（1~21）。 */
    function contrastRatio(a, b) {
      const la = relLuminance(a), lb = relLuminance(b)
      const [hi, lo] = la >= lb ? [la, lb] : [lb, la]
      return (hi + 0.05) / (lo + 0.05)
    }

    /** alpha 合成：fg 以自身 alpha 盖在不透明底 bg 上，返回不透明色。 */
    function mixOver(fg, bg, alpha = fg[3] ?? 1) {
      const a = Math.min(1, Math.max(0, alpha))
      const mix = (f, b) => Math.round(f * a + b * (1 - a))
      return [mix(fg[0], bg[0]), mix(fg[1], bg[1]), mix(fg[2], bg[2]), 1]
    }

    /** 按背景亮度自动取"互斥"前景色：深底 → 近白，浅底 → 近黑（保证 WCAG AA）。 */
    function pickAutoFg(bg) {
      const light = [255, 255, 255, 1]
      const dark = [18, 21, 26, 1]
      return contrastRatio(light, bg) >= contrastRatio(dark, bg) ? light : dark
    }

    /** 输出 rgb() 字符串。 */
    function toCss(rgb) {
      return `rgb(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])})`
    }

    const GUARD_SURFACES = {
      base: '--dsw-alias-bg-base',
      l1: '--dsw-alias-bg-layer-1',
      l2: '--dsw-alias-bg-layer-2',
      ovl: '--dsw-alias-bg-overlay',
      brand: '--dsw-alias-brand-primary',
      page: null, // 面板页：运行时从真实 DOM 上溯测量
    }
    const GUARD_SEMANTIC = {
      brand: '--dsw-alias-brand-primary',
      ok: '--dsw-alias-state-success-primary',
      warn: '--dsw-alias-state-warn-primary',
      err: '--dsw-alias-state-error-primary',
    }
    const GUARD_TEXT_SURFACES = ['page', 'l1', 'l2', 'ovl']
    const guardSetVars = new Set()
    let guardProbeEl = null

    function ensureProbe() {
      if (guardProbeEl?.isConnected) return guardProbeEl
      guardProbeEl = document.createElement('div')
      guardProbeEl.setAttribute('data-mhy-probe', '')
      Object.assign(guardProbeEl.style, {
        position: 'fixed', left: '-9999px', top: '-9999px', width: '1px', height: '1px',
        pointerEvents: 'none', visibility: 'hidden',
      })
      document.body.appendChild(guardProbeEl)
      return guardProbeEl
    }

    function readTokenColor(tokenName) {
      try {
        const probe = ensureProbe()
        probe.style.background = ''
        probe.style.background = `var(${tokenName})`
        const c = parseCssColor(getComputedStyle(probe).backgroundColor)
        return c && c[3] > 0 ? c : null
      } catch { return null }
    }

    function effectiveBgOf(selector) {
      try {
        let node = document.querySelector(selector)
        const layers = []
        while (node && node.nodeType === 1) {
          const c = parseCssColor(getComputedStyle(node).backgroundColor)
          if (c && c[3] > 0) {
            layers.push(c)
            if (c[3] >= 1) break
          }
          node = node.parentElement
        }
        if (!layers.length) return null
        let bg = layers[layers.length - 1]
        for (let i = layers.length - 2; i >= 0; i--) bg = mixOver(layers[i], bg)
        return bg
      } catch { return null }
    }

    function applyGuardVars() {
      if (typeof document === 'undefined') return
      const root = document.documentElement
      const setVar = (k, v) => { root.style.setProperty(k, v); guardSetVars.add(k) }
      const delVar = (k) => { root.style.removeProperty(k); guardSetVars.delete(k) }

      const baseRgb = readTokenColor(GUARD_SURFACES.base) ?? [255, 255, 255, 1]
      const surfaces = {}
      for (const [name, token] of Object.entries(GUARD_SURFACES)) {
        if (token === null) continue
        const rgb = readTokenColor(token)
        surfaces[name] = rgb ? mixOver(rgb, baseRgb) : null
      }
      const pageLive = effectiveBgOf('.mhy-page')
        ?? readTokenColor('--dsw-specific-sidebar-fill')
        ?? baseRgb
      surfaces.page = mixOver(pageLive, baseRgb)

      if (surfaces.ovl) setVar('--mhy-solid-ovl', toCss(surfaces.ovl)); else delVar('--mhy-solid-ovl')

      for (const [name, rgb] of Object.entries(surfaces)) {
        const keys = ['fg', 'fg2', 'fg3', 'line', 'line2'].map((k) => `--mhy-${k}-${name}`)
        if (!rgb) { keys.forEach(delVar); continue }
        const fg = pickAutoFg(rgb)
        setVar(keys[0], toCss(fg))
        setVar(keys[1], toCss(mixOver(fg, rgb, 0.72)))
        setVar(keys[2], toCss(mixOver(fg, rgb, 0.55)))
        setVar(keys[3], toCss(mixOver(fg, rgb, 0.22)))
        setVar(keys[4], toCss(mixOver(fg, rgb, 0.40)))
      }

      for (const [sem, token] of Object.entries(GUARD_SEMANTIC)) {
        const semRgb = readTokenColor(token)
        for (const sname of GUARD_TEXT_SURFACES) {
          const key = `--mhy-${sem}-${sname}`
          const surf = surfaces[sname]
          if (!semRgb || !surf) { delVar(key); continue }
          setVar(key, contrastRatio(semRgb, surf) >= 4.5 ? toCss(semRgb) : `var(--mhy-fg-${sname})`)
        }
      }
    }

    let guardTimer = null
    function scheduleGuard() {
      if (guardTimer != null) return
      guardTimer = setTimeout(() => { guardTimer = null; applyGuardVars() }, 60)
    }

    /** apply() 里安装：立即算 + 重试（等 token 注入）+ theme/change 订阅；返回清理函数。 */
    function installThemeGuard(ctx) {
      let stopped = false
      const timers = []
      const run = () => { if (!stopped) applyGuardVars() }
      run()
      for (const d of [150, 500, 1500]) timers.push(setTimeout(run, d))
      const off = typeof ctx?.on === 'function' ? ctx.on('theme/change', run) : null
      return () => {
        stopped = true
        timers.forEach(clearTimeout)
        // scheduleGuard 的 60ms 挂起 timer 也要清：否则禁用清理（删变量/探针）后
        // 它仍会触发 applyGuardVars() 重新 setProperty 并重建探针节点 → 变量泄漏。
        if (guardTimer != null) { clearTimeout(guardTimer); guardTimer = null }
        off?.()
        for (const k of Array.from(guardSetVars)) document.documentElement?.style?.removeProperty(k)
        guardSetVars.clear()
        guardProbeEl?.remove()
        guardProbeEl = null
      }
    }

    /* ================= toast（自绘，挂 document.body） ================= */

    let toastBox = null
    function ensureToastBox() {
      if (toastBox?.isConnected) return toastBox
      toastBox = document.createElement('div')
      toastBox.setAttribute('data-mhy-toasts', '')
      Object.assign(toastBox.style, {
        position: 'fixed', right: '18px', bottom: '18px', zIndex: 3000,
        display: 'flex', flexDirection: 'column', gap: '8px', alignItems: 'flex-end',
        pointerEvents: 'none',
      })
      document.body.appendChild(toastBox)
      return toastBox
    }

    /** 右下角小条 toast：6s 自动消失；仅展示节点（非第二应用根），离开时随 box 一起移除。 */
    function notify(text) {
      if (typeof document === 'undefined') return
      const box = ensureToastBox()
      const item = document.createElement('div')
      item.setAttribute('data-mhy-toast', '')
      item.textContent = String(text ?? '')
      Object.assign(item.style, {
        maxWidth: '320px', padding: '9px 14px', borderRadius: '10px', fontSize: '12px',
        lineHeight: '1.5', pointerEvents: 'auto',
        background: 'var(--mhy-solid-ovl, var(--dsw-alias-bg-overlay, #fff))',
        color: 'var(--mhy-fg-ovl, var(--dsw-alias-label-primary, #1f2328))',
        border: '1px solid var(--mhy-line-ovl, var(--dsw-alias-border-l1, rgba(31,35,40,.15)))',
        boxShadow: '0 6px 20px rgba(0,0,0,.18)',
        opacity: '0', transform: 'translateY(6px)', transition: 'opacity .18s, transform .18s',
      })
      box.appendChild(item)
      requestAnimationFrame(() => {
        item.style.opacity = '1'
        item.style.transform = 'translateY(0)'
      })
      setTimeout(() => {
        item.style.opacity = '0'
        item.style.transform = 'translateY(6px)'
        setTimeout(() => {
          item.remove()
          if (toastBox && !toastBox.childElementCount) { toastBox.remove(); toastBox = null }
        }, 220)
      }, 6000)
    }

    /* ================= 状态存储（图标徽标 + 状态迁移 diff） =================
     * PanelIcon 恒挂（不随面板切换卸载），轮询装在 apply 的 ctx.effect 里，
     * 数据放这个模块级小 store；页面刷新后 store 归零 → 以当前状态为基线，不补发历史迁移。 */

    const STATUS_STORE = {
      aggregate: null,
      offline: false,
      listeners: new Set(),
      update(aggregate, offline) {
        this.aggregate = aggregate ?? null
        this.offline = Boolean(offline)
        for (const l of Array.from(this.listeners)) {
          try { l() } catch { /* 监听者异常不拖垮轮询 */ }
        }
      },
      subscribe(l) { this.listeners.add(l); return () => this.listeners.delete(l) },
    }

    /** 上一次见到的每 provider 状态（diff 用；只在有基线后才弹 toast，持续同态不重复弹）。 */
    const lastProviderStatus = new Map()

    /* ================= 插件装配期共享（apply 里赋值） ================= */

    let LOCALE_T = (key) => key
    let fetchHub = async () => null

    /** provider id → 显示名（与卡片标题同源 locale）：toast「记忆「X」」说人话，不暴露原始 id。 */
    function providerLabel(id) {
      if (id === 'cognee') return LOCALE_T('providerCognee')
      if (id === 'tdai') return LOCALE_T('providerTdai')
      return id
    }

    /** 状态迁移 diff：进入 down / 恢复 healthy / 转 degraded 各弹一条；基线前与持续同态不弹。 */
    function diffAndNotify(providers) {
      for (const [id, info] of Object.entries(providers ?? {})) {
        const next = typeof info?.status === 'string' ? info.status : null
        if (!next) continue
        const prev = lastProviderStatus.get(id)
        if (prev && prev !== next) {
          const key = next === 'down' ? 'toastDown' : next === 'healthy' ? 'toastRecovered' : next === 'degraded' ? 'toastDegraded' : null
          if (key) notify(LOCALE_T(key, { name: providerLabel(id) }))
        }
        lastProviderStatus.set(id, next)
      }
    }

    /* ================= Host HTTP API ================= */

    async function call(method, path, body) {
      const res = await fetch(`${API_BASE}${path}`, {
        method,
        cache: 'no-store',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      let payload = null
      try { payload = await res.json() } catch { /* ignore */ }
      if (!res.ok) return { ok: false, error: { message: payload?.error ?? `HTTP ${res.status}` } }
      return { ok: true, value: payload }
    }

    /* ================= 小部件 ================= */

    /** 状态点颜色类：healthy 绿 / degraded 黄 / down 红 / 其余（含离线、未知）灰。 */
    function dotClass(status, offline) {
      if (offline) return 'mhy-dot-off'
      if (status === 'healthy') return 'mhy-dot-ok'
      if (status === 'degraded') return 'mhy-dot-warn'
      if (status === 'down') return 'mhy-dot-err'
      return 'mhy-dot-off'
    }

    /** 时间展示：缺省 "—"；1 分钟内"刚刚"，1 小时内"n 分钟前"，当天 HH:mm，否则 MM-DD HH:mm。 */
    function fmtTime(value, t, now = Date.now()) {
      const ms = typeof value === 'number' && Number.isFinite(value) ? value : Date.parse(value)
      if (!Number.isFinite(ms)) return t('none')
      const diff = now - ms
      if (diff >= 0 && diff < 60_000) return t('justNow')
      if (diff >= 0 && diff < 3_600_000) return t('minAgo', { n: Math.floor(diff / 60_000) })
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
      const startOfDay = new Date(now); startOfDay.setHours(0, 0, 0, 0)
      if (ms >= startOfDay.getTime()) return hm
      return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
    }

    /**
     * 层语义配色：probe（L1/L2）失败归红；writeBack（L3 写入回读）失败归黄——
     * 红只留给 L1/L2 的 down，「未检索到」不是失联信号（可能是还没 cognify 收敛）。
     * 每档 { mark, cls, label? }；label 是可选 locale key 生成器（L1/L2 不加前缀，与既有行同构）。
     */
    const LAYER_PALETTE = {
      probe: {
        ok: { mark: '✓', cls: 'mhy-layer-mark-ok' },
        fail: { mark: '✕', cls: 'mhy-layer-mark-err' },
        idle: { mark: '—', cls: 'mhy-layer-mark-idle' },
      },
      writeBack: {
        ok: { mark: '✓', cls: 'mhy-layer-mark-ok', label: () => 'l3Confirmed' },
        fail: { mark: '✳', cls: 'mhy-layer-mark-warn', label: () => 'l3Miss' },
        // '—'（灰）：unsupported 是「未启用」，no-session 是「无会话身份」，都不是失败。
        idle: { mark: '—', cls: 'mhy-layer-mark-idle', label: (code) => (code === 'no-session' ? 'l3NoSession' : 'l3Idle') },
      },
    }

    /**
     * 层（L1/L2/L3）明细行：ok true 绿勾 / false 叉 / '—' 或非布尔灰杠 + code + detail 摘要。
     * variant='writeBack'（L3）在摘要前多一句人话状态：「已确认落库 / 未检索到 / 未启用」。
     * 形状防御：ok 不是布尔一律按 '—' 渲染，绝不把脏数据画成绿勾。
     */
    function LayerRow({ label, layer, t, variant = 'probe' }) {
      const ok = layer?.ok
      const palette = LAYER_PALETTE[variant] ?? LAYER_PALETTE.probe
      const state = ok === true ? palette.ok : ok === false ? palette.fail : palette.idle
      const code = layer?.code != null ? String(layer.code) : ''
      const summary = [
        state.label ? t(state.label(code)) : '',
        code,
        String(layer?.detail ?? '').trim(),
      ].filter(Boolean).join(' · ')
      return h('div', { className: 'mhy-layer-row' },
        h('span', { className: 'mhy-layer-name' }, label),
        h('span', { className: state.cls + ' mhy-layer-mark' }, state.mark),
        h('span', { className: 'mhy-layer-detail', title: summary }, summary || t('none')),
        layer?.at != null ? h('span', { className: 'mhy-layer-at' }, fmtTime(layer.at, t)) : null)
    }

    function Switch({ checked, onChange, title }) {
      return h('button', {
        type: 'button', role: 'switch', 'aria-checked': String(checked), title,
        className: 'mhy-switch' + (checked ? ' mhy-switch-on' : ''),
        onClick: (e) => { e.stopPropagation(); onChange(!checked) },
      }, h('span', { className: 'mhy-switch-knob' }))
    }

    /**
     * 组件式下拉（弃用原生 select）：触发按钮 + 绝对定位 popover 列表。
     * 关闭路径：点击外部（document mousedown 委托，ref 判定）/ Escape / 选中后自动关。
     * 键盘：Enter/Space 展开，Esc 关闭，列表内 ↑↓ 移动 + Enter 选中。
     * 浮层右对齐触发按钮（右对齐展开，右侧卡片并排时不向右溢出屏幕）。
     */
    function TierSelect({ value, options, onChange, ariaLabel }) {
      const [open, setOpen] = useState(false)
      const wrapRef = useRef(null)
      const current = options.find((o) => o.value === value) ?? options[0]

      // 点击外部关闭：mousedown 捕获在 document 上，目标不在浮层容器内即收起
      useEffect(() => {
        if (!open) return
        const onDown = (e) => {
          if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false)
        }
        document.addEventListener('mousedown', onDown, true)
        return () => document.removeEventListener('mousedown', onDown, true)
      }, [open])

      const onKeyDown = (e) => {
        if (e.key === 'Escape') { setOpen(false); return }
        if (!open && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setOpen(true); return }
        if (!open) return
        const idx = options.findIndex((o) => o.value === value)
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          const next = e.key === 'ArrowDown'
            ? Math.min(options.length - 1, Math.max(0, idx) + 1)
            : Math.max(0, (idx < 0 ? options.length : idx) - 1)
          onChange(options[next].value)
        } else if (e.key === 'Enter') {
          e.preventDefault()
          setOpen(false) // Enter 已在展开态即视为确认当前项并收起
        }
      }

      return h('div', { className: 'mhy-select-wrap', ref: wrapRef, onKeyDown },
        h('button', {
          type: 'button', className: 'mhy-select-btn', 'aria-haspopup': 'listbox',
          'aria-expanded': String(open), 'aria-label': ariaLabel,
          onClick: () => setOpen((o) => !o),
        },
          h('span', { className: 'mhy-select-value' }, current?.label ?? ''),
          h('span', { className: 'mhy-select-arrow', 'aria-hidden': true }, open ? '▲' : '▼')),
        open && h('div', { className: 'mhy-select-pop', role: 'listbox' },
          options.map((o) => h('button', {
            key: o.value, type: 'button', role: 'option', 'aria-selected': String(o.value === value),
            className: 'mhy-select-item' + (o.value === value ? ' mhy-select-item-active' : ''),
            onClick: () => { onChange(o.value); setOpen(false) },
          },
            h('span', { className: 'mhy-select-item-mark' }, o.value === value ? '✓' : ''),
            h('span', { className: 'mhy-select-item-label' }, o.label)))))
    }

    /* ================= 侧栏图标 ================= */

    /**
     * 侧栏图标：与 icon.svg 同一套几何（36 格），currentColor 跟随主题/激活色。
     * 右上角按聚合状态叠徽标圆点：down 红 / degraded 黄 / healthy 与未知无点。
     */
    function PanelIcon({ size = 18, active = false }) {
      const stroke = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      const line = { fill: 'none', stroke, strokeWidth: 2.3, strokeLinecap: 'round', strokeLinejoin: 'round' }
      const node = { fill: stroke, stroke: 'none' }
      const [badge, setBadge] = useState(() => STATUS_STORE.aggregate)
      useEffect(() => STATUS_STORE.subscribe(() => setBadge(STATUS_STORE.aggregate)), [])
      const dot = badge === 'down' ? 'mhy-badge-err' : badge === 'degraded' ? 'mhy-badge-warn' : null
      return h('span', { className: 'mhy-icon-wrap', style: { position: 'relative', display: 'inline-flex' } },
        h('svg', {
          viewBox: '0 0 36 36', width: size, height: size, fill: 'none', 'aria-hidden': true,
        },
          h('ellipse', { ...line, cx: 14, cy: 10, rx: 7, ry: 2.8 }),
          h('path', { ...line, d: 'M7 10v13.5a7 2.8 0 0 0 14 0V10' }),
          h('path', { ...line, d: 'M7 16.7a7 2.8 0 0 0 14 0' }),
          h('path', { ...line, strokeWidth: 2.1, d: 'M26.1 23.2 27.84 20.88' }),
          h('circle', { ...node, cx: 24.6, cy: 25.2, r: 2.5 }),
          h('circle', { ...node, cx: 28.8, cy: 19.6, r: 1.6 })),
        dot ? h('span', { className: 'mhy-badge ' + dot }) : null)
    }

    /* ================= 面板页 ================= */

    /** PanelPage 挂载期标记：本次挂载只 fire-and-forget 一次全量深检（防 StrictMode/重渲染重复触发）。 */
    let mountCheckFired = false

    /**
     * PanelPage：挂载期间 3s 轮询 /status/detail（React useEffect 清理定时器与
     * visibilitychange 监听）；轮询失败静默置 offline（灰点），不弹错误。
     */
    function PanelPage({ t }) {
      const [snap, setSnap] = useState(null)
      const [offline, setOffline] = useState(false)
      const [config, setConfig] = useState(null)   // GET /config 的 { hub, cognee }
      const [checking, setChecking] = useState({}) // providerId -> true 深检进行中

      const refresh = useCallback(async () => {
        const r = await fetchHub(true)
        if (r) { setSnap(r.snapshot); setOffline(false) } else { setOffline(true) }
      }, [])

      // 挂载即 fire-and-forget 一次全量深检（spec §7：打开面板时深检）：
      // 不 await 阻塞渲染；探针幂等只读，卸载后无需取消；每挂载周期只发一次，
      // 切走再切回（重新挂载）会再触发一次 → 每次打开面板都拿到新鲜数据。
      useEffect(() => {
        if (mountCheckFired) return
        mountCheckFired = true
        fetch(`${API_BASE}/check`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }).catch(() => { /* 失败由轮询状态点反映，不打扰 */ })
        // 卸载复位：使重新挂载（切走再切回）能再次深检，兑现"每次打开面板都拿新鲜数据"。
        return () => { mountCheckFired = false }
      }, [])

      // 3s 轮询 + visibilitychange→visible 立即刷新；卸载时全部清理。
      useEffect(() => {
        refresh()
        const timer = setInterval(refresh, 3000)
        const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [refresh])

      // 配置只在挂载时拉一次；增删改走 POST 后局部刷新。
      useEffect(() => {
        call('GET', '/config').then((r) => { if (r.ok) setConfig(r.value) }).catch(() => {})
      }, [])

      const providers = snap?.providers ?? {}

      const runCheck = async (id) => {
        if (checking[id]) return
        setChecking((c) => ({ ...c, [id]: true }))
        try {
          const r = await call('POST', '/check', { provider: id })
          if (r.ok) setSnap((s) => ({ ...(s ?? {}), providers: { ...(s?.providers ?? {}), ...(r.value?.providers ?? {}) } }))
          else notify(t('checkFailed')) // 手动体检失败要给可见反馈（HTTP 500 等）
        } catch {
          notify(t('checkFailed')) // 网络异常同理；状态点由轮询反映
        }
        setChecking((c) => ({ ...c, [id]: false }))
        refresh()
      }

      const saveConfig = async (patch, cogneePatch) => {
        const payload = {}
        if (patch) payload.hub = { providers: patch }
        if (cogneePatch) payload.cognee = cogneePatch
        const r = await call('POST', '/config', payload)
        if (!r.ok) return false // 失败反馈由调用方 toast（卡片保存按钮）
        if (cogneePatch) {
          // cognee 连接段落盘后重新拉取：apiKeyHint 掩码与实际值以文件为准。
          call('GET', '/config').then((rr) => { if (rr.ok) setConfig(rr.value) }).catch(() => {})
        } else {
          setConfig((c) => ({ ...(c ?? {}), hub: { ...(c?.hub ?? {}), ...(r.value?.hub ?? {}) } }))
        }
        return true
      }

      const aggregate = offline ? null : snap?.aggregate
      const events = Array.isArray(snap?.events) ? snap.events : []

      return h('div', { className: 'mhy-page' },
        h(Style, null),
        h('div', { className: 'mhy-page-head' },
          h('div', null,
            h('h2', { className: 'mhy-page-title' }, t('panelTitle')),
            h('p', { className: 'mhy-page-desc' }, t('panelDesc'))),
          h('div', { className: 'mhy-aggregate' },
            h('span', { className: 'mhy-aggregate-label' }, t('aggregateLabel')),
            h('span', { className: 'mhy-dot ' + dotClass(aggregate, offline) }),
            h('span', null, offline ? t('offline')
              : aggregate === 'healthy' ? t('aggregateHealthy')
              : aggregate === 'degraded' ? t('aggregateDegraded')
              : aggregate === 'down' ? t('aggregateDown') : t('offline')))),
        h('div', { className: 'mhy-cards' },
          h(ProviderCard, { id: 'cognee', info: providers.cognee, t, cfg: config?.hub?.providers?.cognee, cogneeInfo: config?.cognee, offline, checking: Boolean(checking.cognee), onCheck: runCheck, onSave: saveConfig }),
          h(ProviderCard, { id: 'tdai', info: providers.tdai, t, cfg: config?.hub?.providers?.tdai, offline, checking: Boolean(checking.tdai), onCheck: runCheck, onSave: saveConfig })),
        h('div', { className: 'mhy-events' },
          h('h3', { className: 'mhy-events-title' }, t('eventsTitle')),
          events.length === 0
            ? h('div', { className: 'mhy-events-empty' }, t('eventsEmpty'))
            : h('div', { className: 'mhy-event-list' }, events.map((ev, i) => h('div', { className: 'mhy-event-row', key: i },
                h('span', { className: 'mhy-event-at' }, fmtTime(ev?.at, t)),
                h('span', { className: 'mhy-event-provider' }, ev?.providerId || t('none')),
                h('span', { className: 'mhy-event-name' }, ev?.event || t('none')),
                h('span', { className: 'mhy-event-detail', title: String(ev?.detail ?? '') }, String(ev?.detail ?? '').trim() || t('none')))))))
    }

    /** provider 卡片：状态点 + L1/L2/L3 + 时间/错误 + 体检按钮 + 启用开关 + 频率档。 */
    function ProviderCard({ id, info, t, cfg, cogneeInfo, offline, checking, onCheck, onSave }) {
      const status = offline ? null : info?.status
      const layers = info?.layers ?? {}
      const enabled = cfg?.enabled !== false
      const tierOptions = [
        { value: 'off', label: t('tierOff') },
        { value: 'eco', label: t('tierEco') },
        { value: 'standard', label: t('tierStandard') },
        { value: 'frequent', label: t('tierFrequent') },
      ]

      // ---- 配置草稿 + 显式「保存」（fix round 3：不再失焦自动保存）----
      // 输入只改本地草稿；点保存才把该卡片的 diff 一次性 POST 出去。
      // 启用开关仍是即时提交（显式点击即生效，不需要保存）。
      const tierServer = typeof cfg?.tier === 'string' ? cfg.tier : 'standard'
      const [tierDraft, setTierDraft] = useState(tierServer)
      useEffect(() => { setTierDraft(tierServer) }, [tierServer])

      // 字段级合并回填：服务端值变化时只回填「用户没改过」的字段（lastServer 记基线），
      // 不覆盖正在输入的内容；apiKey 是只写字段，草稿恒从空开始（服务端只回掩码）。
      const lastServer = useRef({})
      const [draft, setDraft] = useState(null)
      useEffect(() => {
        const server = { baseUrl: cfg?.baseUrl ?? '', serviceId: cfg?.serviceId ?? '' }
        setDraft((d) => {
          const prev = d ?? {}
          const next = { ...prev, apiKey: prev.apiKey ?? '' }
          for (const [field, value] of Object.entries(server)) {
            if (prev[field] === undefined || prev[field] === lastServer.current[field]) next[field] = value
          }
          return next
        })
        lastServer.current = server
      }, [cfg?.baseUrl, cfg?.serviceId])

      const lastCogServer = useRef({})
      const [cogDraft, setCogDraft] = useState(null)
      useEffect(() => {
        const server = { baseUrl: cogneeInfo?.baseUrl ?? '', datasetName: cogneeInfo?.datasetName ?? '' }
        setCogDraft((d) => {
          const prev = d ?? {}
          const next = { ...prev, apiKey: prev.apiKey ?? '' }
          for (const [field, value] of Object.entries(server)) {
            if (prev[field] === undefined || prev[field] === lastCogServer.current[field]) next[field] = value
          }
          return next
        })
        lastCogServer.current = server
      }, [cogneeInfo?.baseUrl, cogneeInfo?.datasetName])

      // 保存态：idle ⇒ saving ⇒ saved（1.5s 后回到 idle，按钮同时恢复 disabled）
      const [saveState, setSaveState] = useState('idle')
      // tdai apiKey 显式清空入口：现状空 = 不改，用户无法清除误存的 key——
      // 点「清除」= 本轮保存 PATCH {tdai:{apiKey:''}}（空串即清空，服务端已有测试覆盖）。
      const [clearKey, setClearKey] = useState(false)
      useEffect(() => {
        if (saveState !== 'saved') return
        const timer = setTimeout(() => setSaveState('idle'), 1500)
        return () => clearTimeout(timer)
      }, [saveState])

      // 该卡片的 diff：空值不算改动（apiKey 只写不回显，非空才带上）；频率档并入保存。
      const trim = (value) => String(value ?? '').trim()
      const ready = Boolean(id === 'tdai' ? draft : cogDraft)
      const patch = {}
      if (ready) {
        const fields = id === 'tdai' ? ['baseUrl', 'serviceId'] : ['baseUrl', 'datasetName']
        const mine = id === 'tdai' ? draft : cogDraft
        const server = id === 'tdai' ? cfg : cogneeInfo
        for (const field of fields) {
          if (trim(mine?.[field]) !== trim(server?.[field])) patch[field] = trim(mine?.[field])
        }
        if (trim(mine?.apiKey)) patch.apiKey = trim(mine.apiKey)
        else if (id === 'tdai' && clearKey) patch.apiKey = '' // 显式清空：空串即清除已存 key
        if (tierDraft !== tierServer) patch.tier = tierDraft
      }
      const dirty = Object.keys(patch).length > 0

      const saveAll = async () => {
        if (!dirty || saveState !== 'idle') return
        setSaveState('saving')
        let okDone = false
        if (id === 'tdai') {
          okDone = await onSave({ tdai: patch }, null)
        } else {
          // cognee 卡：连接段走独立写路径（body.cognee），频率档走 hub 段。
          const { tier: nextTier, ...cogneePatch } = patch
          okDone = await onSave(
            nextTier !== undefined ? { cognee: { tier: nextTier } } : null,
            Object.keys(cogneePatch).length ? cogneePatch : null,
          )
        }
        if (okDone) {
          // 明文不留在输入框：已交给服务端（只回掩码）
          setDraft((d) => ({ ...(d ?? {}), apiKey: '' }))
          setCogDraft((d) => ({ ...(d ?? {}), apiKey: '' }))
          setClearKey(false) // 清空意图已提交，复位
          setSaveState('saved')
        } else {
          setSaveState('idle')
          notify(t('configSaveFailed'))
        }
      }

      const [flash, setConfigFlash] = useState('')
      useEffect(() => {
        if (!flash) return
        const timer = setTimeout(() => setConfigFlash(''), 2000)
        return () => clearTimeout(timer)
      }, [flash])

      const toggleEnabled = async (next) => {
        const okDone = await onSave({ [id]: { enabled: next } })
        if (okDone) setConfigFlash(t('saved'))
      }

      return h('div', { className: 'mhy-card' + (enabled ? '' : ' mhy-card-off') },
        h('div', { className: 'mhy-card-head' },
          h('span', { className: 'mhy-dot ' + dotClass(status, offline) }),
          h('span', { className: 'mhy-card-title' }, t(id === 'cognee' ? 'providerCognee' : 'providerTdai'),
            id === 'tdai' ? h('span', { className: 'mhy-card-sub' }, 'tdai') : null),
          h('span', { className: 'mhy-card-status-text' },
            offline ? t('offline')
              : status === 'healthy' ? t('statusHealthy')
              : status === 'degraded' ? t('statusDegraded')
              : status === 'down' ? t('statusDown') : t('statusUnknown')),
          h('button', {
            type: 'button', className: 'mhy-btn', disabled: checking,
            onClick: () => onCheck(id),
          }, checking ? t('checking') : t('checkNow')),
          h(Switch, { checked: enabled, onChange: toggleEnabled, title: t('enabled') })),
        flash ? h('div', { className: 'mhy-card-flash' }, flash) : null,
        info?.lastError ? h('div', { className: 'mhy-card-error', title: String(info.lastError) }, `${t('lastError')}: ${String(info.lastError)}`) : null,
        h('div', { className: 'mhy-layers' },
          h(LayerRow, { label: 'L1', layer: layers.L1, t }),
          h(LayerRow, { label: 'L2', layer: layers.L2, t }),
          h(LayerRow, { label: 'L3', layer: layers.L3, t, variant: 'writeBack' })),
        h('div', { className: 'mhy-l3-hint' }, t('l3Hint')),
        h('div', { className: 'mhy-card-times' },
          h('span', null, `${t('lastCheck')}: ${fmtTime(info?.lastCheckAt, t)}`),
          h('span', null, `${t('lastOk')}: ${fmtTime(info?.lastOkAt, t)}`)),
        h('div', { className: 'mhy-card-config' },
          h('label', { className: 'mhy-field' },
            h('span', { className: 'mhy-field-label' }, t('tier')),
            h(TierSelect, { value: tierDraft, options: tierOptions, onChange: setTierDraft, ariaLabel: t('tier') })),
          id === 'tdai'
            ? h(React.Fragment, null,
                // 地址与 serviceId 合并为一行两段：仍是两个独立字段（保存时一次提交两项），
                // 只做布局合并——不拼字符串、不做解析。
                h('label', { className: 'mhy-field' },
                  h('span', { className: 'mhy-field-label' }, t('tdaiAddressLabel')),
                  h('div', { className: 'mhy-inline-row' },
                    h('input', {
                      className: 'mhy-input mhy-inline-main', value: draft?.baseUrl ?? '',
                      placeholder: t('tdaiBaseUrlPlaceholder'), 'aria-label': t('tdaiBaseUrl'),
                      onChange: (e) => setDraft((d) => ({ ...(d ?? {}), baseUrl: e.target.value })),
                    }),
                    h('span', { className: 'mhy-inline-sep', 'aria-hidden': true }),
                    h('input', {
                      className: 'mhy-input mhy-inline-sub', value: draft?.serviceId ?? '',
                      placeholder: t('tdaiServiceIdPlaceholder'), 'aria-label': t('tdaiServiceId'),
                      onChange: (e) => setDraft((d) => ({ ...(d ?? {}), serviceId: e.target.value })),
                    }))),
                h('label', { className: 'mhy-field' },
                  h('span', { className: 'mhy-field-label' }, t('tdaiApiKeyLabel')),
                  h('div', { className: 'mhy-inline-row' },
                    h('input', {
                      className: 'mhy-input mhy-inline-main', type: 'password', value: draft?.apiKey ?? '',
                      // 只回掩码：已存 key 显示为 前4…后4；从未设置则提示「留空则不发送鉴权头」。
                      placeholder: cfg?.apiKeyHint || t('tdaiApiKeyPlaceholder'),
                      onChange: (e) => {
                        setClearKey(false) // 重新输入即撤销清空意图
                        setDraft((d) => ({ ...(d ?? {}), apiKey: e.target.value }))
                      },
                    }),
                    // 显式「清空」逃生口：误存的 key 不能只能覆盖不能删除。
                    h('button', {
                      type: 'button', className: 'mhy-btn', title: t('tdaiApiKeyClearHint'),
                      onClick: () => {
                        setClearKey(true)
                        setDraft((d) => ({ ...(d ?? {}), apiKey: '' }))
                      },
                    }, t('tdaiApiKeyClear')))),
                // conversationId 已确认是死配置：字段照旧留在 hubConfig 里（向后兼容），
                // 但面板不再渲染输入框，只用一行小字说明身份是自动取的。
                h('div', { className: 'mhy-hint' }, t('tdaiSessionHint')),
                h('div', { className: 'mhy-hint' }, t('tdaiApiKeyHint')))
            : h(React.Fragment, null,
                h('label', { className: 'mhy-field' },
                  h('span', { className: 'mhy-field-label' }, t('cogneeBaseUrl')),
                  h('input', {
                    className: 'mhy-input', value: cogDraft?.baseUrl ?? '',
                    onChange: (e) => setCogDraft((d) => ({ ...(d ?? {}), baseUrl: e.target.value })),
                  })),
                h('label', { className: 'mhy-field' },
                  h('span', { className: 'mhy-field-label' }, t('cogneeDataset')),
                  h('input', {
                    className: 'mhy-input', value: cogDraft?.datasetName ?? '',
                    onChange: (e) => setCogDraft((d) => ({ ...(d ?? {}), datasetName: e.target.value })),
                  })),
                h('label', { className: 'mhy-field' },
                  h('span', { className: 'mhy-field-label' }, t('cogneeApiKey')),
                  h('input', {
                    className: 'mhy-input', type: 'password', value: cogDraft?.apiKey ?? '',
                    placeholder: cogneeInfo?.apiKeyHint || '—',
                    onChange: (e) => setCogDraft((d) => ({ ...(d ?? {}), apiKey: e.target.value })),
                  })),
                h('div', { className: 'mhy-hint' }, t('cogneeEditableHint'))),
          // 卡片底部：显式保存（无改动时 disabled；成功后 1.5s 显示「已保存 ✓」）
          h('div', { className: 'mhy-card-save' },
            h('button', {
              type: 'button', className: 'mhy-btn mhy-btn-save',
              disabled: !dirty || saveState === 'saving',
              onClick: saveAll,
            }, saveState === 'saved' ? t('saveButtonSaved')
              : saveState === 'saving' ? t('saveButtonSaving')
              : t('saveButton')))))
    }

    /* ================= 样式（守卫变量优先，主题 token 兜底，硬编码保底） ================= */

    const STYLE_TEXT = `
.mhy-page{display:flex;flex-direction:column;gap:12px;height:100%;overflow:auto;padding:20px 24px;box-sizing:border-box;color:var(--mhy-fg-page, var(--dsw-alias-label-primary, #1f2328))}
.mhy-page-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}
.mhy-page-title{margin:0;font-size:18px;font-weight:600}
.mhy-page-desc{margin:4px 0 0;font-size:12px;color:var(--mhy-fg2-page, var(--dsw-alias-label-secondary, #57606a))}
.mhy-aggregate{display:flex;align-items:center;gap:8px;font-size:13px;flex:none}
.mhy-aggregate-label{color:var(--mhy-fg3-page, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)))}
.mhy-dot{width:8px;height:8px;border-radius:50%;display:inline-block;flex:none;box-shadow:0 0 0 1px var(--mhy-line-page, var(--dsw-alias-border-l1, rgba(31,35,40,.15)))}
.mhy-dot-ok{background:var(--dsw-alias-state-success-primary, #1a7f37)}
.mhy-dot-warn{background:var(--dsw-alias-state-warn-primary, #9a6700)}
.mhy-dot-err{background:var(--dsw-alias-state-error-primary, #cf222e)}
.mhy-dot-off{background:var(--dsw-alias-state-idle-primary, #8c959f)}
.mhy-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:14px}
.mhy-card{background:var(--dsw-alias-bg-layer-1, #ffffff);border:1px solid var(--mhy-line-l1, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:8px;min-width:0}
.mhy-card-off{opacity:.55}
.mhy-card-head{display:flex;align-items:center;gap:8px}
.mhy-card-title{font-weight:600;font-size:14px;flex:1;min-width:0}
.mhy-card-sub{margin-left:6px;font-weight:400;font-size:10px;color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)));font-family:monospace}
.mhy-card-status-text{font-size:12px;color:var(--mhy-fg2-l1, var(--dsw-alias-label-secondary, #57606a))}
.mhy-card-flash{font-size:11px;color:var(--mhy-ok-l1, var(--dsw-alias-state-success-primary, #1a7f37))}
.mhy-card-error{font-size:12px;color:var(--mhy-err-l1, var(--dsw-alias-state-error-primary, #cf222e));word-break:break-all;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mhy-layers{display:flex;flex-direction:column;gap:4px;border-top:1px dashed var(--mhy-line-l1, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));padding-top:8px}
.mhy-layer-row{display:flex;align-items:center;gap:8px;font-size:12px;min-width:0}
.mhy-layer-name{flex:none;font-family:monospace;color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)))}
.mhy-layer-mark{flex:none;width:14px;text-align:center;font-weight:600}
.mhy-layer-mark-ok{color:var(--mhy-ok-l1, var(--dsw-alias-state-success-primary, #1a7f37))}
.mhy-layer-mark-err{color:var(--mhy-err-l1, var(--dsw-alias-state-error-primary, #cf222e))}
.mhy-layer-mark-warn{color:var(--mhy-warn-l1, var(--dsw-alias-state-warn-primary, #9a6700))}
.mhy-layer-mark-idle{color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)))}
.mhy-layer-detail{flex:1;min-width:0;color:var(--mhy-fg2-l1, var(--dsw-alias-label-secondary, #57606a));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mhy-layer-at{flex:none;font-size:11px;color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)));font-variant-numeric:tabular-nums}
.mhy-l3-hint{font-size:11px;line-height:1.5;color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)))}
.mhy-card-times{display:flex;gap:14px;font-size:11px;color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)));font-variant-numeric:tabular-nums}
.mhy-card-config{display:flex;flex-direction:column;gap:8px;border-top:1px dashed var(--mhy-line-l1, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));padding-top:8px}
.mhy-field{display:flex;flex-direction:column;gap:4px;font-size:12px}
.mhy-field-label{color:var(--mhy-fg2-l1, var(--dsw-alias-label-secondary, #57606a))}
.mhy-input,.mhy-select-btn{border:1px solid var(--mhy-line2-base, var(--dsw-alias-border-l2, rgba(31,35,40,.28)));background:var(--dsw-alias-bg-base, #ffffff);color:var(--mhy-fg-base, var(--dsw-alias-label-primary, #1f2328));border-radius:8px;padding:6px 10px;font-size:12px;box-sizing:border-box}
.mhy-input{width:100%}
.mhy-input:disabled{opacity:.6;cursor:not-allowed}
/* tdai「服务地址 + 服务 ID」一行两段：主输入框吃剩余宽度，竖分隔线，serviceId 固定 96px。
   两段仍是两个独立 input（各自失焦 PATCH），只是视觉合并——不拼字符串、不做解析。 */
.mhy-inline-row{display:flex;align-items:center;gap:8px;min-width:0}
.mhy-inline-main{flex:1;min-width:0}
.mhy-inline-sub{flex:none;width:96px}
.mhy-inline-sep{flex:none;width:1px;height:20px;background:var(--mhy-line-l1, var(--dsw-alias-border-l1, rgba(31,35,40,.15)))}
/* 组件式下拉（TierSelect）：按钮与其它输入框同宽（占满 label 内容宽度），popover 与按钮等宽。
   为什么必须全宽：TierSelect 挂在 <label class="mhy-field"> 里，浏览器会把 label 上任意空白处的点击
   转发给第一个可标注控件（就是这颗 button）——按钮若是 fit-content，右侧空白就变成隐形触发区。
   按钮占满后可选区与按钮重合，空白区随之消失。 */
.mhy-select-wrap{position:relative;width:100%;max-width:100%}
.mhy-select-btn{display:flex;align-items:center;gap:6px;cursor:pointer;text-align:left;width:100%;min-width:96px;max-width:100%}
.mhy-select-btn:hover{border-color:var(--mhy-brand-l1, var(--dsw-alias-brand-primary, #0969da))}
.mhy-select-value{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mhy-select-arrow{flex:none;font-size:9px;color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)))}
.mhy-select-pop{position:absolute;top:calc(100% + 4px);left:0;width:100%;min-width:100%;box-sizing:border-box;background:var(--dsw-alias-bg-overlay, #ffffff);border:1px solid var(--mhy-line-ovl, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.18);padding:4px;display:flex;flex-direction:column;gap:1px;z-index:1200;color:var(--mhy-fg-ovl, var(--dsw-alias-label-primary, #1f2328))}
.mhy-select-item{display:flex;align-items:center;gap:6px;border:none;background:transparent;color:var(--mhy-fg-ovl, var(--dsw-alias-label-primary, #1f2328));font:inherit;font-size:12px;padding:7px 8px;border-radius:6px;cursor:pointer;text-align:left;white-space:nowrap}
.mhy-select-item:hover{background:var(--dsw-alias-bg-layer-2, rgba(129,139,152,.12))}
.mhy-select-item-active{color:var(--mhy-brand-ovl, var(--dsw-alias-brand-primary, #0969da));font-weight:600}
.mhy-select-item-mark{flex:none;width:14px;text-align:center}
.mhy-select-item-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}
.mhy-switch{width:32px;height:18px;border-radius:9px;border:1px solid var(--mhy-line2-l2, var(--dsw-alias-border-l2, rgba(31,35,40,.28)));background:var(--dsw-alias-bg-layer-2, rgba(129,139,152,.12));position:relative;cursor:pointer;padding:0;box-shadow:inset 0 0 0 1px rgba(0,0,0,.08);flex:none}
.mhy-switch-knob{position:absolute;top:1px;left:1px;width:14px;height:14px;border-radius:50%;background:var(--mhy-fg2-l2, var(--dsw-alias-label-secondary, #57606a));box-shadow:0 1px 2px rgba(0,0,0,.35);transition:left .15s,background .15s}
.mhy-switch-on{background:var(--dsw-alias-brand-primary, #0969da);border-color:var(--dsw-alias-brand-primary, #0969da)}
.mhy-switch-on .mhy-switch-knob{left:15px;background:var(--mhy-fg-brand, #ffffff)}
.mhy-btn{border:1px solid var(--mhy-line2-l1, var(--dsw-alias-border-l2, rgba(31,35,40,.28)));background:var(--dsw-alias-bg-layer-1, #ffffff);color:var(--mhy-fg-l1, var(--dsw-alias-label-primary, #1f2328));border-radius:8px;padding:5px 12px;font-size:12px;cursor:pointer;flex:none}
.mhy-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2, rgba(129,139,152,.12))}
.mhy-btn:disabled{opacity:.5;cursor:default}
.mhy-card-save{display:flex;justify-content:flex-end;align-items:center;gap:8px;border-top:1px dashed var(--mhy-line-l1, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));padding-top:8px}
.mhy-btn-save{background:var(--dsw-alias-brand-primary, #0969da);border-color:transparent;color:var(--mhy-fg-brand, #ffffff);font-weight:600;min-width:88px}
.mhy-btn-save:hover:not(:disabled){filter:brightness(1.05)}
.mhy-btn-save:disabled{background:var(--dsw-alias-bg-layer-2, rgba(129,139,152,.12));border-color:var(--mhy-line-l1, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));color:var(--mhy-fg3-l1, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)));opacity:1}
.mhy-hint{font-size:11px;color:var(--mhy-fg2-l1, var(--dsw-alias-label-secondary, #57606a))}
.mhy-events{display:flex;flex-direction:column;gap:6px}
.mhy-events-title{margin:0;font-size:14px;font-weight:600}
.mhy-events-empty{font-size:12px;color:var(--mhy-fg3-page, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)));padding:14px;border:1px dashed var(--mhy-line-page, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));border-radius:10px}
.mhy-event-list{display:flex;flex-direction:column;max-height:260px;overflow:auto;border:1px solid var(--mhy-line-page, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));border-radius:10px}
.mhy-event-row{display:flex;align-items:center;gap:10px;font-size:12px;padding:6px 10px;border-bottom:1px solid var(--mhy-line-page, var(--dsw-alias-border-l1, rgba(31,35,40,.15)));min-width:0}
.mhy-event-row:last-child{border-bottom:none}
.mhy-event-at{flex:none;color:var(--mhy-fg3-page, var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, #6e7781)));font-variant-numeric:tabular-nums}
.mhy-event-provider{flex:none;font-family:monospace;color:var(--mhy-brand-page, var(--dsw-alias-brand-primary, #0969da))}
.mhy-event-name{flex:none;font-weight:600}
.mhy-event-detail{flex:1;min-width:0;color:var(--mhy-fg2-page, var(--dsw-alias-label-secondary, #57606a));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mhy-icon-wrap{position:relative;display:inline-flex}
.mhy-badge{position:absolute;top:-3px;right:-3px;width:8px;height:8px;border-radius:50%;pointer-events:none}
.mhy-badge-err{background:var(--dsw-alias-state-error-primary, #cf222e)}
.mhy-badge-warn{background:var(--dsw-alias-state-warn-primary, #9a6700)}
`.trim()

    function Style() {
      // 挂载时机正好可测量 page 表面（.mhy-page 已入 DOM），补一次守卫计算
      useEffect(() => { scheduleGuard() }, [])
      return h('style', { key: 'mhy-style' }, STYLE_TEXT)
    }

    /* ================= 插件装配 ================= */

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS), NS)
        // 主题对比度守卫：注入 --mhy-* 变量并随 theme/change 重算
        ctx.effect(() => installThemeGuard(ctx), NS + ': theme guard')

        const t = (key, params) => {
          const snap = ctx.locale?.getLocale?.() ?? { id: 'zh' }
          const dict = DICTS[snap.id] ?? DICTS.zh
          let text = dict[key] ?? key
          if (params) {
            for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
          }
          return text
        }
        LOCALE_T = t

        /**
         * 轮询一次状态：detail=true 拉 /status/detail（含 events），否则 /status（轻量）。
         * 成功 → 更新 store + 状态迁移 diff；失败 → store 置离线（灰点），静默。
         */
        fetchHub = async (detail) => {
          const r = await call('GET', detail ? '/status/detail' : '/status').catch(() => null)
          if (!r || !r.ok || !r.value || typeof r.value !== 'object') {
            STATUS_STORE.update(null, true)
            return null
          }
          STATUS_STORE.update(r.value.aggregate, false)
          diffAndNotify(r.value.providers)
          return { snapshot: r.value }
        }

        // PanelIcon 恒挂：30s 轮询 /status + visibilitychange 立即刷新，
        // 定时器与监听器都在 ctx.effect 的清理函数里回收。
        ctx.effect(() => {
          fetchHub(false)
          const timer = setInterval(() => { fetchHub(false) }, 30_000)
          const onVisible = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') fetchHub(false)
          }
          document.addEventListener('visibilitychange', onVisible)
          return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisible)
          }
        }, NS + ': status polling')

        // 侧边栏图标（点击 → layout.selectPanel(PANEL_ID) → main 面板）
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 50, locale: NS, label: () => t('panelTitle') },
          PanelIcon,
        )), NS + ': panel icon')

        // 中央面板页（挂载期间 3s 轮询在组件 useEffect 内，随卸载清理）
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: PANEL_ID, locale: NS },
          () => h(PanelPage, { t }),
        )), NS + ': panel page')
      },
    }
  },
})

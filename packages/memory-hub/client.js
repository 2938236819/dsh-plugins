/**
 * @wfm-cn/dsh-memory-hub —— 客户端半部（M1 占位面板）。
 *
 * 形态照 @wfm-cn/dsh-mcp-connectors 的 client.js：
 *   - `window.__ModuleLoader__.load({ id, factory })` 注册，React 由宿主 require('react') 注入；
 *   - factory 返回 `{ inject: ['slots', 'locale'], apply(ctx) }`；
 *   - apply 里用 `ctx.effect` + `ctx.slots.inject` 注册两个槽位：
 *       `sidebar.panellist`（左侧栏图标，id / order / locale 见下）与
 *       `main`（中央面板页，key = PANEL_ID，点侧栏图标即切到本面板）。
 *
 * 本任务只渲染静态占位页：面板骨架先跑通侧栏 → 主面板的注册链路，
 * 真实分层状态展示（cognee / tdai 的 L1/L2/L3）在后续任务接入。
 */
window.__ModuleLoader__.load({
  id: '@wfm-cn/dsh-memory-hub',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 面板标识：侧栏图标 id 与 main 面板 key 共用同一个值。 */
    const PANEL_ID = 'memory-hub'
    /** locale 命名空间：`ctx.locale.register(NS, DICTS)` 用它注册，注册项上的 locale 也用它。 */
    const NS = 'memory-hub'

    /** 本包文案字典：t(key) 里按当前语言取，缺 key 回退 key 本身。 */
    const DICTS = {
      zh: { panelTitle: '记忆' },
      en: { panelTitle: 'Memory' },
    }

    /* ================= 图标 ================= */

    /**
     * 侧栏图标：与 icon.svg 同一套几何（36 格），但用 currentColor 跟随主题/激活色。
     * 记忆库（三层盘片）+ 库外关联节点。
     */
    function PanelIcon({ size = 18, active = false }) {
      const stroke = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      const line = { fill: 'none', stroke, strokeWidth: 2.3, strokeLinecap: 'round', strokeLinejoin: 'round' }
      const node = { fill: stroke, stroke: 'none' }
      return h('svg', {
        viewBox: '0 0 36 36', width: size, height: size, fill: 'none', 'aria-hidden': true,
      },
        h('ellipse', { ...line, cx: 14, cy: 10, rx: 7, ry: 2.8 }),
        h('path', { ...line, d: 'M7 10v13.5a7 2.8 0 0 0 14 0V10' }),
        h('path', { ...line, d: 'M7 16.7a7 2.8 0 0 0 14 0' }),
        h('path', { ...line, strokeWidth: 2.1, d: 'M26.1 23.2 27.84 20.88' }),
        h('circle', { ...node, cx: 24.6, cy: 25.2, r: 2.5 }),
        h('circle', { ...node, cx: 28.8, cy: 19.6, r: 1.6 }),
      )
    }

    /* ================= 面板页（M1 占位） ================= */

    const PAGE = {
      display: 'flex', flexDirection: 'column', gap: 16,
      padding: '32px 40px', boxSizing: 'border-box', height: '100%', overflow: 'auto',
      color: 'var(--dsw-alias-label-primary)',
    }
    const TITLE = { margin: 0, fontSize: 20, lineHeight: '28px', fontWeight: 600 }
    const DESC = { margin: 0, fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-secondary)' }
    const CARD = {
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 12,
      padding: '16px 18px',
      background: 'var(--dsw-alias-bg-layer-1)',
      display: 'flex', flexDirection: 'column', gap: 6,
      maxWidth: 620,
    }
    const EYEBROW = { margin: 0, fontSize: 12, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' }
    const BODY = { margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' }

    function PanelPage({ t }) {
      return h('div', { style: PAGE },
        h('div', null,
          h('h2', { style: TITLE }, '记忆连接器（M1）'),
          h('p', { style: DESC }, '观测版占位页：随后在这里分层展示 cognee / tdai 两套记忆的健康状态。')),
        h('div', { style: CARD },
          h('p', { style: EYEBROW }, t('panelTitle')),
          h('p', { style: BODY }, '面板骨架已就绪：探针、状态机与 HTTP 路由将在后续任务接入。')))
    }

    /* ================= 插件装配 ================= */

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS), NS + ': locale')

        const t = (key) => {
          const snap = ctx.locale?.getLocale?.() ?? { id: 'zh' }
          const dict = DICTS[snap.id] ?? DICTS.zh
          return dict[key] ?? key
        }

        // 侧边栏图标（点击 → layout.selectPanel(PANEL_ID) → main 面板）
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 50, locale: NS, label: () => t('panelTitle') },
          PanelIcon,
        )), NS + ': panel icon')

        // 中央面板页
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: PANEL_ID, locale: NS },
          () => h(PanelPage, { t }),
        )), NS + ': panel page')
      },
    }
  },
})

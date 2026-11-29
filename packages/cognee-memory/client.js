/**
 * @wfm-cn/dsh-cognee-memory —— 客户端半部（DSH 设置页里的「Cognee 记忆」）。
 *
 * 与 @wfm-cn/dsh-storage 的 client.js 保持同一形态：
 *   - IIFE 包裹，`globalThis.__ModuleLoader__.load({ id, factory })` 注册
 *   - factory 返回 exports，`apply` / `inject` 挂在 exports 上
 *   - `settings.section` 通过 ctx.slots.inject + register 注册
 *
 * 视觉与 DSH 原生设置页一致：全部用 `--dsw-alias-*` 变量；下拉用与
 * dsh-storage 相同的自绘 Select（原生 <select> 在深色主题下样式不可控）。
 *
 * 数据走宿主半部（index.js）的 webServer 路由：
 *   GET  /cognee-memory/config
 *   POST /cognee-memory/config
 */
(() => {
  "use strict";

  // ── 设计令牌（全部取 DSH 原生变量）────────────────────────────────────────
  const T = {
    cardBg: "var(--dsw-alias-bg-layer-1)",
    control: "var(--dsw-alias-bg-multi-select)",
    border: "1px solid var(--dsw-alias-border-l2)",
    hover: "var(--dsw-alias-interactive-bg-hover)",
    label1: "var(--dsw-alias-label-primary)",
    label2: "var(--dsw-alias-label-secondary)",
    label3: "var(--dsw-alias-label-tertiary)",
    accent: "var(--dsw-alias-state-business-primary)",
    contrast: "var(--dsw-alias-label-contrast, #fff)",
    ok: "var(--dsw-alias-state-ok, #34c759)",
    error: "var(--dsw-alias-state-error-primary, #e5484d)",
  };

  const CARD = {
    background: T.cardBg,
    border: T.border,
    borderRadius: 12,
    padding: "16px 18px",
    boxSizing: "border-box",
  };
  const CARD_TITLE = {
    fontSize: 12,
    lineHeight: "16px",
    color: T.label3,
    margin: 0,
    marginBottom: 10,
  };
  const ROW = {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    minHeight: 32,
  };
  const CONTROL = {
    background: T.control,
    border: T.border,
    borderRadius: 8,
    padding: "4px 10px",
    fontSize: 13,
    color: T.label1,
    outline: "none",
    boxSizing: "border-box",
    fontFamily: "inherit",
  };
  const INPUT = { ...CONTROL, width: 200 };
  const BUTTON = {
    borderRadius: 8,
    padding: "6px 14px",
    fontSize: 13,
    border: "none",
    background: T.accent,
    color: T.contrast,
    cursor: "pointer",
    fontFamily: "inherit",
  };
  const BUTTON_GHOST = {
    borderRadius: 8,
    padding: "6px 14px",
    fontSize: 13,
    background: "transparent",
    border: T.border,
    color: T.label1,
    cursor: "pointer",
    fontFamily: "inherit",
  };
  const DISABLED = { opacity: 0.5, cursor: "default" };

  const SELECT_OPEN_EVENT = "dsh-cognee-select-open";

  // ── 自绘 Select（与 dsh-storage 同款）──────────────────────────────────────
  function createSelect(React) {
    const h = React.createElement;

    const trigger = {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      background: T.control,
      border: T.border,
      borderRadius: 8,
      padding: "4px 10px",
      fontSize: 13,
      color: T.label1,
      outline: "none",
      minWidth: 0,
      width: 220,
      cursor: "pointer",
      textAlign: "left",
      fontFamily: "inherit",
    };
    const popover = {
      position: "fixed",
      background: T.cardBg,
      border: T.border,
      borderRadius: 12,
      padding: 6,
      boxShadow: "0 8px 24px rgba(0,0,0,.4)",
      zIndex: 1000,
      boxSizing: "border-box",
    };
    const optionStyle = (active) => ({
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      padding: "8px 12px",
      borderRadius: 8,
      fontSize: 13,
      color: T.label1,
      cursor: "pointer",
      background: active ? T.hover : "transparent",
      whiteSpace: "nowrap",
    });

    return function Select(props) {
      const [open, setOpen] = React.useState(false);
      const [active, setActive] = React.useState(0);
      const [pos, setPos] = React.useState(null);
      const btnRef = React.useRef(null);

      const close = React.useCallback(() => setOpen(false), []);

      React.useEffect(() => {
        if (!open) return;
        const onOther = () => setOpen(false);
        const onDown = (event) => {
          const el = btnRef.current;
          if (el && event.target instanceof Node && el.contains(event.target)) return;
          const target = event.target;
          if (target && target.closest("[data-cognee-select-popover]")) return;
          setOpen(false);
        };
        const onKey = (event) => {
          if (event.key === "Escape") setOpen(false);
        };
        window.addEventListener(SELECT_OPEN_EVENT, onOther);
        window.addEventListener("mousedown", onDown);
        window.addEventListener("keydown", onKey);
        return () => {
          window.removeEventListener(SELECT_OPEN_EVENT, onOther);
          window.removeEventListener("mousedown", onDown);
          window.removeEventListener("keydown", onKey);
        };
      }, [open]);

      function toggle() {
        if (open) {
          setOpen(false);
          return;
        }
        const el = btnRef.current;
        const rect =
          el && typeof el.getBoundingClientRect === "function"
            ? el.getBoundingClientRect()
            : { left: 0, top: 0, bottom: 0, width: 220 };
        setPos({ left: rect.left, top: rect.bottom + 4, width: rect.width });
        setActive(Math.max(0, props.options.indexOf(props.value)));
        window.dispatchEvent(new window.Event(SELECT_OPEN_EVENT));
        setOpen(true);
      }

      function onTriggerKey(event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          toggle();
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          if (!open) toggle();
        }
      }

      function choose(value) {
        props.onChange(value);
        setOpen(false);
      }

      function onListKey(event) {
        const total = props.options.length;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const delta = event.key === "ArrowDown" ? 1 : -1;
          setActive((prev) => (prev + delta + total) % total);
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          const value = props.options[active];
          if (value !== undefined) choose(value);
        }
      }

      return h(
        "div",
        { style: { position: "relative", display: "inline-block" } },
        h(
          "button",
          {
            type: "button",
            ref: btnRef,
            style: trigger,
            "data-testid": props.testId,
            "aria-haspopup": "listbox",
            "aria-expanded": open ? "true" : "false",
            disabled: props.disabled === true,
            onClick: toggle,
            onKeyDown: onTriggerKey,
          },
          h("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } }, props.value),
          h("span", { "aria-hidden": "true", style: { color: T.label3 } }, "▾"),
        ),
        open
          ? h(
              "div",
              {
                role: "listbox",
                "data-cognee-select-popover": "",
                "data-testid": props.testId === undefined ? undefined : `${props.testId}-listbox`,
                style: { ...popover, minWidth: pos === null ? 220 : pos.width, left: pos === null ? 0 : pos.left, top: pos === null ? 0 : pos.top },
                onKeyDown: onListKey,
              },
              props.options.map((option, index) =>
                h(
                  "div",
                  {
                    key: option,
                    role: "option",
                    "aria-selected": option === props.value ? "true" : "false",
                    "data-testid": props.testId === undefined ? undefined : `${props.testId}-option-${option}`,
                    style: optionStyle(option === props.value || index === active),
                    onMouseEnter: () => setActive(index),
                    onClick: () => choose(option),
                  },
                  h("span", null, option),
                  option === props.value
                    ? h("span", { "aria-hidden": "true", style: { color: T.label1 } }, "✓")
                    : null,
                ),
              ),
            )
          : null,
      );
    };
  }

  const CONFIG_URL = "/cognee-memory/config";

  function createPanel(require) {
    const React = require("react");
    const h = React.createElement;
    const Select = createSelect(React);

    function request(url, init) {
      return fetch(url, init || { cache: "no-store" }).then((res) =>
        res.json().then((data) => {
          if (!res.ok) throw new Error((data && (data.error || data.detail)) || "HTTP " + res.status);
          return data;
        }),
      );
    }

    function Toggle(props) {
      const style = props.on
        ? { borderRadius: 999, padding: "3px 12px", fontSize: 12, border: "none", background: T.accent, color: T.contrast, cursor: "pointer", fontFamily: "inherit" }
        : { borderRadius: 999, padding: "3px 12px", fontSize: 12, background: "transparent", border: T.border, color: T.label2, cursor: "pointer", fontFamily: "inherit" };
      return h(
        "button",
        { type: "button", style, "data-testid": props.testId, onClick: () => props.onChange(!props.on) },
        props.on ? "已开启" : "已关闭",
      );
    }

    function Field(props) {
      return h(
        "div",
        { style: ROW },
        h(
          "div",
          { style: { minWidth: 0, flex: 1 } },
          h("div", { style: { fontSize: 13, color: T.label2 } }, props.label),
          props.hint ? h("div", { style: { fontSize: 11, color: T.label3, marginTop: 2, lineHeight: "15px" } }, props.hint) : null,
        ),
        props.children,
      );
    }

    return function Panel() {
      const [data, setData] = React.useState(null);
      const [form, setForm] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [msg, setMsg] = React.useState(null);

      function load() {
        request(CONFIG_URL)
          .then((payload) => {
            setData(payload);
            setForm(payload.settings);
            setMsg(null);
          })
          .catch((error) => setMsg({ ok: false, text: "读取失败：" + String(error.message || error) }));
      }

      React.useEffect(() => {
        load();
      }, []);

      function patch(key, value) {
        setForm((prev) => Object.assign({}, prev, { [key]: value }));
      }

      function save() {
        setBusy(true);
        setMsg(null);
        request(CONFIG_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(form),
        })
          .then((payload) => {
            setData(payload);
            setForm(payload.settings);
            setMsg({ ok: true, text: "已保存，即时生效（无需重启）" });
          })
          .catch((error) => setMsg({ ok: false, text: "保存失败：" + String(error.message || error) }))
          .finally(() => setBusy(false));
      }

      if (!form) {
        return h(
          "div",
          { style: { ...CARD, fontSize: 13, color: T.label2 }, "data-testid": "cognee-memory-loading" },
          msg ? msg.text : "正在读取 Cognee 配置…",
        );
      }

      const hasKey = Boolean(data && data.hasApiKey);
      const num = (key, opts) =>
        h("input", {
          type: "number",
          style: { ...INPUT, width: 140 },
          value: form[key],
          min: opts.min,
          max: opts.max,
          step: opts.step,
          onChange: (e) => patch(key, e.target.value === "" ? 0 : Number(e.target.value)),
        });

      return h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 14 }, "data-testid": "cognee-memory-settings" },

        // 状态 + 连接
        h(
          "div",
          { style: CARD },
          h("p", { style: CARD_TITLE }, "连接"),
          h(
            Field,
            {
              label: "API Key",
              hint: hasKey ? "已配置：" + data.apiKeyHint : "未配置，可写入 " + data.paths.credentialFile,
            },
            h("span", { style: { fontSize: 12, color: hasKey ? T.ok : T.error } }, hasKey ? "就绪" : "缺失"),
          ),
          h(Field, { label: "服务地址" },
            h("input", {
              style: INPUT,
              value: form.baseUrl,
              onChange: (e) => patch("baseUrl", e.target.value),
            })),
          h(Field, { label: "数据集名", hint: "写入与检索都围绕这个数据集" },
            h("input", {
              style: INPUT,
              value: form.datasetName,
              onChange: (e) => patch("datasetName", e.target.value),
            })),
        ),

        // 开关
        h(
          "div",
          { style: CARD },
          h("p", { style: CARD_TITLE }, "开关"),
          h(Field, { label: "自动召回", hint: "每轮对话前检索并注入上下文，超时 " + form.timeoutMs + "ms 就跳过" },
            h(Toggle, { on: form.autoRecall, testId: "cognee-auto-recall", onChange: (v) => patch("autoRecall", v) })),
          h(Field, { label: "自动捕获", hint: "每轮结束后把用户消息 + 本轮最终回答写回数据集" },
            h(Toggle, { on: form.autoCapture, testId: "cognee-auto-capture", onChange: (v) => patch("autoCapture", v) })),
          h(Field, { label: "自动建图", hint: "add 之后按冷却时间后台 cognify；不建图就搜不到" },
            h(Toggle, { on: form.autoCognify, testId: "cognee-auto-cognify", onChange: (v) => patch("autoCognify", v) })),
        ),

        // 参数
        h(
          "div",
          { style: CARD },
          h("p", { style: CARD_TITLE }, "参数"),
          h(Field, { label: "检索方式", hint: "CHUNKS 纯向量最快；GRAPH_COMPLETION 走 LLM，慢" },
            h(Select, {
              value: form.searchType,
              options: data.searchTypes || ["CHUNKS"],
              onChange: (v) => patch("searchType", v),
              testId: "cognee-search-type",
            })),
          h(Field, { label: "召回条数" }, num("topK", { min: 1, max: 20, step: 1 })),
          h(Field, { label: "注入字数上限" }, num("maxChars", { min: 100, max: 4000, step: 50 })),
          h(Field, { label: "召回超时 (ms)" }, num("timeoutMs", { min: 500, max: 60000, step: 500 })),
          h(Field, { label: "建图冷却 (ms)", hint: "两次自动 cognify 的最小间隔，默认 300000（5 分钟）" },
            num("cognifyCooldownMs", { min: 60000, step: 60000 })),
        ),

        // 操作
        h(
          "div",
          { style: CARD },
          h(
            "div",
            { style: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } },
            h(
              "button",
              { type: "button", style: busy ? { ...BUTTON, ...DISABLED } : BUTTON, disabled: busy, onClick: save, "data-testid": "cognee-save" },
              busy ? "保存中…" : "保存",
            ),
            h("button", { type: "button", style: busy ? { ...BUTTON_GHOST, ...DISABLED } : BUTTON_GHOST, disabled: busy, onClick: load }, "撤销修改"),
            msg ? h("span", { style: { fontSize: 12, color: msg.ok ? T.ok : T.error } }, msg.text) : null,
          ),
          h(
            "p",
            {
              style: {
                fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                fontSize: 11,
                color: T.label3,
                wordBreak: "break-all",
                margin: 0,
                marginTop: 10,
              },
            },
            "配置写入 " + data.paths.settingsFile + "，优先级高于 bundle 默认值；保存后立即生效，不需要重启 DSH。",
          ),
        ),
      );
    };
  }

  const manifest = "@wfm-cn/dsh-cognee-memory";
  const loader = globalThis.__ModuleLoader__;
  if (typeof loader === "object" && loader !== null && typeof loader.load === "function") {
    loader.load({
      id: manifest,
      factory: (require) => {
        const Panel = createPanel(require);
        function apply(ctx) {
          globalThis.__DSH_COGNEE_MEMORY_CLIENT__ = true;
          if (!ctx.slots || typeof ctx.slots.inject !== "function") {
            globalThis.__DSH_COGNEE_MEMORY_ERR__ = "slots 服务不可用";
            return;
          }
          ctx.slots.inject("settings.section", () =>
            ctx.slots.register(
              { name: "settings.section", id: "cognee-memory", order: 26, label: () => "Cognee 记忆" },
              Panel,
            ),
          );
        }
        const exports = {};
        exports.apply = apply;
        exports.inject = ["slots"];
        return exports;
      },
    });
  }
})();

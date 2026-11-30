# Memory Hub M1（观测版）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增 `@wfm-cn/dsh-memory-hub` 包：左上角侧栏"记忆"入口 + 连接器风格面板，实时分层展示 cognee / tdai 两套记忆的健康状态（只读观测，不改 cognee-memory）。

**Architecture:** 宿主半部 = 适配器注册表（cognee/tdai 探针）+ 状态机 + 定时调度器 + webServer 路由 + `memory_health_report` 工具；客户端半部 = `sidebar.panellist` 图标 + `main` 面板页，轮询同源路由。所有探测走宿主进程，绝不阻塞对话钩子。

**Tech Stack:** Node ESM 纯 JS（无构建步骤、零新增运行时依赖，node stdlib fetch）；测试用 `node --test` + 本地 mock HTTP 服务；客户端 React（宿主 require 注入）。

**Spec:** `docs/superpowers/specs/2026-11-29-memory-hub-design.md`（本计划实现其 **M1 里程碑**；M2 写入必达队列、M3 tdai L3 回读在 M1 验收后另立计划）。

## Global Constraints

- 包平铺结构照仓库惯例：`index.js`（宿主）+ `client.js`（客户端）+ `cordis.patch.yml` + `package.json` + `icon.svg` + `locale/{zh,en}.json` + `README.md` + `test/`；`"type":"module"`；新增宿主模块文件须同步加进 package.json `files`。
- cognee 鉴权 = `x-api-key` 请求头（来源优先级：配置注入 > 环境变量 `COGNEE_API_KEY` > `~/.dsh/cognee-api-key`）；**禁止 Bearer**。
- tdai 默认地址 `http://localhost:8096`；请求头 `x-tdai-service-id` + `x-conversation-id`；**禁止把容器 IP（172.18.0.x）写进任何默认值**。
- 探针超时：轻 3000ms / 中 10000ms；所有探针、钩子、工具 execute 必须整体 try/catch，任何异常不得抛入对话主链路。
- 频率档（分钟）：`off`=不跑心跳；`eco`=轻30/中60；`standard`=轻10/中30（默认）；`frequent`=轻5/中15。
- 确认失败 = 首次失败后 30s 内复测一次、连续两次失败；toast 只在**状态迁移**时发（进入 down、恢复 healthy）；持续 down 期间的重复探针失败不重复 toast。
- **M1 状态判定口径**：healthy/degraded/down 只由 L1+L2 决定（L3 显示"—"，不计入状态；L3 与"队列重试中→degraded"规则在 M2/M3 启用）。
- 存储：`~/.dsh/memory-hub/{config.json,state.json,events.jsonl}`；events 滚动保留 200 条；state.json 读写失败降级内存态 + warn，不抛出。
- 凭据永不下发前端：API Key 掩码格式 `前6位…后4位`。
- 可见文案走 locale 服务（`locale/zh.json` 为准，`en.json` 对应翻译）；zh 缺 key 时回退 key 本身。
- 面板状态轮询：面板打开 3s/次；面板关闭图标 30s/次；`visibilitychange` 回前台立即刷新（以宿主状态为准，浏览器节流只影响及时性）。

## Review Focus

1. cognee **空库**：`POST /api/v1/search` 返回 404 + `NoDataError`/`No searchable memory` 必须判**健康**（否则新装用户永久红标）→ Task 2 测试钉死。
2. cognee **401 凭据轮换**：先清缓存重读凭据文件一次再重试，仍 401 才判 auth 失败 → Task 2 测试钉死。
3. `~/.dsh/cognee-memory.json` 半写入/损坏：`JSON.parse` 抛错必须容错回退默认值继续探活，不得让适配器构造失败 → Task 2 测试钉死。
4. 浏览器后台 tab 节流使 toast 延迟：接受延迟但回前台必须立即刷新并补发最新状态 → Task 6 实现 + Task 7 人工验收。
5. 探针/钩子异常外泄到对话链路（用户消息轮次被插件错误打断）→ Task 5 测试（钩子喂坏事件不抛）+ Task 7 验收。

---

### Task 1: 包骨架 + 最小面板（先装进 DSH 验证注册链路）

**Files:**
- Create: `packages/memory-hub/package.json`
- Create: `packages/memory-hub/cordis.patch.yml`
- Create: `packages/memory-hub/icon.svg`（"记忆"意象：数据库/图谱节点 + 时刻表意，原创绘制）
- Create: `packages/memory-hub/locale/zh.json`、`locale/en.json`（key：`panelTitle`="记忆"/"Memory"，先只有这一个 key）
- Create: `packages/memory-hub/client.js`（ModuleLoader 工厂 + 两个槽位注册 + 静态占位面板页）
- Create: `packages/memory-hub/index.js`（最小 apply：`export const name='memory-hub'`，空逻辑）
- Create: `packages/memory-hub/README.md`（占位：一句话用途）

**Interfaces:**
- Produces: 面板注册模式（后续 Task 6 复用同两段注册代码）：`ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name:'sidebar.panellist', id:'memory-hub', order:50, locale:'memory-hub', label:() => t('panelTitle') }, PanelIcon))`；`ctx.slots.inject('main', () => ctx.slots.register({ name:'main', key:'memory-hub', locale:'memory-hub' }, () => h(PanelPage)))`。`t` 用本包 locale 字典（`dict[key] ?? key`，照 mcp-connectors/client.js:1436 附近实现）。
- 活样本：`packages/mcp-connectors/client.js:1436-1459`（注册选项）与 `packages/cognee-memory/package.json`（manifest 字段）。

- [ ] **Step 1: 写 package.json / cordis.patch.yml / icon.svg / locale / 最小 index.js+client.js**

`package.json` 照 cognee-memory 格式：`name "@wfm-cn/dsh-memory-hub"`、`version 0.1.0`、`type module`、`exports {".":"./index.js","./client":"./client.js","./locale/*.json":"./locale/*.json","./icon":"./icon.svg"}`、`files` 列全、`dsh.bundle.patch "./cordis.patch.yml"`、`dsh.client {platform:"web", immediately:true, inject:["@deepseek-ai/dsh-client-ui-sidebar","@deepseek-ai/dsh-client-ui-conversation"]}`。`cordis.patch.yml`：insert row `{id: memory-hub, name: '@wfm-cn/dsh-memory-hub', config: {providers:{cognee:{enabled:true,tier:standard}, tdai:{enabled:true,tier:standard, baseUrl:'http://localhost:8096', serviceId: default}}}}`。client.js 占位面板页渲染静态文本"记忆连接器（M1）"。

- [ ] **Step 2: 语法与清单自检**

Run: `node --check packages/memory-hub/index.js && node --check packages/memory-hub/client.js`
Expected: 无输出（语法通过）

- [ ] **Step 3: 安装进 profile**

用 `plugin_manager` `action: install_bundle`、`target` = 本包绝对路径（会弹审批）；若工具不可用，告知用户在 **Plugins > Add plugin** 选择本目录安装。
Expected: 结果 `application: applied` 且无 error 级 warnings。

- [ ] **Step 4: 运行态确认**

请用户在 Web GUI 确认：左上角侧栏出现"记忆"图标（排在连接器附近），点击后主面板区显示占位页。
Expected: 图标与占位页均可见；不可见则按插件排查清单处理后再进 Task 2。

- [ ] **Step 5: Commit**

```bash
git add packages/memory-hub
git commit -m "feat(memory-hub): 包骨架与最小面板（图标+占位页）"
```

---

### Task 2: cognee / tdai 适配器（L1+L2 探针纯函数）

**Files:**
- Create: `packages/memory-hub/adapters.js`
- Create: `packages/memory-hub/test/helpers/mock-server.mjs`（`node:http` 起临时端口，可编程剧本：状态码/延迟/拒连/坏 JSON）
- Create: `packages/memory-hub/test/adapters.test.mjs`

**Interfaces:**
- Produces（Task 4/5 依赖，签名精确）:

```js
export const PROBE_TIMEOUTS = { light: 3000, medium: 10000 }
export function createCogneeAdapter(opts)   // → { id:'cognee', probeLight():Promise<ProbeResult>, probeMedium():Promise<ProbeResult> }
export function createTdaiAdapter(opts)     // → { id:'tdai',   probeLight():Promise<ProbeResult>, probeMedium():Promise<ProbeResult> }
export async function readCogneeConnection(opts) // → { baseUrl, datasetName, apiKey }（容错见下）
// ProbeResult = { ok:boolean, code:'ok'|'no-data'|'unreachable'|'timeout'|'auth'|'server', layer:'L1'|'L2', detail:string, latencyMs:number }
```

- 判定表（实现按表写，测试按表钉）：
  - cognee `probeLight`：`GET {baseUrl}/health` → 2xx=ok；ECONNREFUSED/DNS 失败=unreachable；abort=timeout；401/403=auth；其它=server。
  - cognee `probeMedium`：`POST {baseUrl}/api/v1/search`，body `{query:'memory-hub ping', searchType:'CHUNKS', datasets:[datasetName], onlyContext:true, topK:1}`，头 `x-api-key` → 200=ok；404 且 detail 含 `NoDataError` 或 `No searchable memory`=ok(code `no-data`)；401=清凭据缓存重读文件重试**一次**，仍 401=auth；其余同上分类。
  - tdai `probeLight/probeMedium`（同一 POST、不同超时）：`POST {baseUrl}/memory-bridge/v3/atomic/search`，头 `x-tdai-service-id`+`x-conversation-id`，body `{query:'cognee', limit:1}` → 信封 `code===0`=ok；`code!==0`=server(detail=message)；拒连=unreachable；abort=timeout。
  - `readCogneeConnection`：settingsFile JSON.parse 抛错 → 回 `{}`（用默认值），不抛出；apiKey 读取顺序 opts.apiKey > env > 凭据文件。

- [ ] **Step 1: 写 mock-server 帮助函数**

```js
// startMockServer(handler) → { port, close() }；handler(req,res,resolver) 可按请求路径/次数返回剧本
```

- [ ] **Step 2: 写失败测试（node:test，逐条对判定表）**

覆盖：cognee health 200/拒连/超时/401；cognee search 200、404 NoDataError 判 ok、401→凭据文件换新后重试成功、401 两次判 auth；readCogneeConnection 坏 JSON 容错；tdai code 0 / code 5 / 拒连 / 超时。
Run: `cd packages/memory-hub && node --test test/adapters.test.mjs`
Expected: FAIL（adapters.js 不存在）

- [ ] **Step 3: 实现 adapters.js（按判定表，勿写超出表格的行为）**

- [ ] **Step 4: 跑测试**

Run: `cd packages/memory-hub && node --test test/adapters.test.mjs`
Expected: PASS（全部用例绿）

- [ ] **Step 5: Commit**

```bash
git add packages/memory-hub/adapters.js packages/memory-hub/test
git commit -m "feat(memory-hub): cognee/tdai 适配器 L1+L2 探针"
```

---

### Task 3: 状态机 + 事件存储（state.js）

**Files:**
- Create: `packages/memory-hub/state.js`
- Create: `packages/memory-hub/test/state.test.mjs`

**Interfaces:**
- Consumes: Task 2 的 `ProbeResult` 形状。
- Produces（Task 4/5 依赖）:

```js
export function createHealthState(opts)   // opts: { stateFile?, eventsFile?, maxEvents=200 } 全部可省略（纯内存态）
//   markProbe(providerId, { ok, code, layer, detail, latencyMs }, at=Date.now())
//     → 仅由"确认后"的结果调用；L1/L2 任一 !ok ⇒ down；全 ok ⇒ healthy（M1 不看 L3）
//   markDegraded(providerId, reason)         // M1 仅预留，M2/M3 启用
//   onTransition(fn) → 取消订阅函数          // fn({providerId, from, to, at, detail})，仅状态迁移时触发（down→down 不触发）
//   getStatus() → { providers:{ [id]:{status:'healthy'|'degraded'|'down', lastCheckAt, lastOkAt, lastError, layers:{L1:{ok,code,at,detail},L2:{...},L3:{ok:'—'}}} }, aggregate }
//   snapshot()                               // getStatus() 全量 + events 近 200 条
//   appendEvent({providerId, event, detail, at})  // 滚动 200；写盘失败降级内存 + 不抛出
//   readEvents() / loadState() / saveState()
export function aggregateStatus(providers)  // 纯函数：任一 down ⇒ down；任一 degraded ⇒ degraded；否则 healthy
```

- [ ] **Step 1: 写失败测试**：迁移矩阵（healthy→down→healthy 各发一次 onTransition；down 期间重复 markProbe 失败不触发）、事件滚动 200 条截断、state.json 存取 roundtrip、saveState 写盘抛错时不向上抛。
Run: `cd packages/memory-hub && node --test test/state.test.mjs`
Expected: FAIL

- [ ] **Step 2: 实现 state.js**

- [ ] **Step 3: 跑测试通过；Commit**

```bash
cd packages/memory-hub && node --test test/state.test.mjs
git add state.js test/state.test.mjs && git commit -m "feat(memory-hub): 健康状态机与观测事件存储"
```

---

### Task 4: 调度器（scheduler.js）

**Files:**
- Create: `packages/memory-hub/scheduler.js`
- Create: `packages/memory-hub/test/scheduler.test.mjs`

**Interfaces:**
- Consumes: Task 2 adapters、Task 3 state。
- Produces（Task 5 依赖）:

```js
export const TIER_INTERVALS_MIN = { off:null, eco:{light:30, medium:60}, standard:{light:10, medium:30}, frequent:{light:5, medium:15} }
export function createScheduler({ adapters, state, hubConfig, timers, recheckDelayMs=30000, sessionProbeThrottleMs=1800000 })
//   timers 可注入 { setTimeout, clearTimeout, setInterval, clearInterval, Date.now }（测试用手动触发桩；默认全局）
//   start() / stop()            // stop 清全部定时器；start 幂等
//   probeNow(providerId, { tier='deep' })  // deep/light/medium；失败 ⇒ timers.setTimeout(recheckDelayMs) 复测一次：
//        复测仍失败 ⇒ state.markProbe(失败)（触发 down 迁移事件）；复测成功 ⇒ state.markProbe(成功)（无事件）
//   maybeSessionProbe(now)      // T1 首轮深检；距上次深检 < sessionProbeThrottleMs 则跳过（多会话去重）
```

- [ ] **Step 1: 写失败测试**（用注入 timers 手动推进）：standard 档注册轻/中两个 interval；探针失败→复测仍败→down 事件一次；失败→复测成功→无事件且状态 healthy；持续 down 的后续心跳失败不再发迁移事件；`off` 档不注册 interval；stop 后无残留定时器；maybeSessionProbe 节流。
Run: `cd packages/memory-hub && node --test test/scheduler.test.mjs`
Expected: FAIL

- [ ] **Step 2: 实现 scheduler.js**

- [ ] **Step 3: 跑测试通过；Commit**

```bash
cd packages/memory-hub && node --test test/scheduler.test.mjs
git add scheduler.js test/scheduler.test.mjs && git commit -m "feat(memory-hub): 探针调度器（频率档+复测确认+首轮深检节流）"
```

---

### Task 5: 宿主接线 index.js（配置 + 钩子 + 路由 + 工具）

**Files:**
- Modify: `packages/memory-hub/index.js`（替换 Task 1 的空实现）
- Create: `packages/memory-hub/test/index-hooks.test.mjs`

**Interfaces:**
- Consumes: Task 2/3/4 全部导出。
- Produces:

```js
export const name = 'memory-hub'
export const inject = ['tools', 'webServer']
export function apply(ctx, config = {})
export function normalizeHubConfig(input) // → { providers:{cognee:{enabled,tier}, tdai:{enabled,tier,baseUrl,serviceId,conversationId}} }，非法值回默认
// 路由（webServer.register prefix '/memory-hub'，sendJson/readJsonBody 照抄 cognee-memory/index.js:317-335 模式）：
//   GET  /status         → state.getStatus()（轻量，徽标轮询）
//   GET  /status/detail  → state.snapshot()（含 events）
//   POST /check          → body {provider?}；逐个 probeNow(deep) 后返回 getStatus()
//   GET  /config         → { hub: hubConfig, cognee: {baseUrl, datasetName, apiKeyHint} }（key 掩码，不下发明文）
//   POST /config         → body.hub 归一化落盘 config.json → 热生效（scheduler.stop→重建 adapters→start）
// 工具 memory_health_report：args { provider?:'cognee'|'tdai', refresh?:boolean }；输出纯文本报告；refresh=true 时先逐个 probeNow
// 钩子：ctx.on('session/event') 事件 type==='turn/start' ⇒ scheduler.maybeSessionProbe()（整体 try/catch + void 异步，绝不阻塞）
```

- cognee 连接参数来源：`readCogneeConnection()`（读 `~/.dsh/cognee-memory.json` + `~/.dsh/cognee-api-key`）；hub 自身配置落盘 `~/.dsh/memory-hub/config.json`，bundle config（cordis.patch.yml）为默认值层。M1 面板对 cognee 字段**只读**（改配置请去 Cognee 设置页—— cognee-memory 运行时只在自身保存时重读该文件，避免双写漂移；M2 统一后放开）。

- [ ] **Step 1: 写失败测试**（node:test，mock ctx：`{on, effect, inject, logger}` 桩 + 内存版 webServer/tools 注册器）：normalizeHubConfig 非法值回退；`/config` GET 不含明文 key（只有 apiKeyHint）；session/event 钩子喂 `{type:'user/message'}` 与坏事件对象均不抛出且不触发探针之外的动作；`turn/start` 触发 maybeSessionProbe。
Run: `cd packages/memory-hub && node --test test/index-hooks.test.mjs`
Expected: FAIL

- [ ] **Step 2: 实现 index.js**（结构照 cognee-memory/index.js:337-577 的 apply 组织方式）

- [ ] **Step 3: 跑单测通过**

- [ ] **Step 4: 安装更新并做运行态验证**（plugin_manager install_bundle 同 Task 1；随后逐条验证）：

```bash
curl -s http://127.0.0.1:<GUI端口>/memory-hub/status          # 期望: {"providers":{...},"aggregate":"healthy"}（真实容器在跑时）
docker stop cognee && sleep 45 && curl -s .../status         # 期望: cognee.status === 'down'（复测确认后）
docker start cognee && sleep 50 && curl -s .../status        # 期望: cognee 恢复 healthy，events 里有一次迁移
```
（GUI 端口以当前会话为准 52767；路由若挂在宿主 webServer 其它端口，以 webServer 实际监听为准，验证时先探。）

- [ ] **Step 5: 请用户在会话里调一次工具** `memory_health_report`，确认返回真实状态文本（验收四证之三：工具可调用）。

- [ ] **Step 6: Commit**

```bash
git add packages/memory-hub/index.js packages/memory-hub/test/index-hooks.test.mjs
git commit -m "feat(memory-hub): 宿主接线（调度/路由/工具/首轮探针）"
```

---

### Task 6: 客户端面板 client.js（卡片 + 配置 + 观测日志 + 徽标 + toast）

**Files:**
- Modify: `packages/memory-hub/client.js`（替换 Task 1 占位页）
- Modify: `packages/memory-hub/locale/zh.json`、`en.json`（补齐全部可见文案 key）

**Interfaces:**
- Consumes: Task 5 的四条路由（响应形状以 Task 5 实现为准，客户端只做形状防御：字段缺失显示"—"）。
- 复刻样本：`packages/mcp-connectors/client.js` 的 ModuleLoader 工厂结构、页面骨架/卡片/开关样式类、主题对比度守卫（`GUARD_SURFACES` 方案可整体复用，NS 换 `memory-hub`）、locale `t()` 用法。

- [ ] **Step 1: 实现数据层**：`useHubStatus()` —— 面板页 3s 轮询 `/status/detail`、PanelIcon 30s 轮询 `/status`；`visibilitychange→visible` 立即刷新；轮询失败静默显示"离线"状态点（灰）。

- [ ] **Step 2: 实现卡片**：每 provider 一张卡——状态点（绿/黄/红/灰）、L1/L2/L3 三行明细、最近检查/最近成功时间、最近错误摘要、「立即体检」按钮（POST `/check`，期间按钮 loading）、启用开关 + 频率档下拉（POST `/config`）；cognee 的地址/凭据字段只读展示 + "修改请前往 Cognee 设置页"提示；tdai 字段可编辑。

- [ ] **Step 3: 实现观测日志流**：snapshot.events 倒序列表（时间、provider、事件、耗时、结果）。

- [ ] **Step 4: 实现徽标与 toast**：PanelIcon 按 aggregate 叠红/黄圆点；`notify(text)` 自绘 toast——固定右下角小条、6s 自动消失、节点挂 `document.body`（仅展示节点，非第二应用根，mcp-connectors 已有挂 body 探针节点的先例）；toast 触发 = 客户端轮询 diff 出的迁移事件：进入 down →「记忆「X」失联（已确认）」，恢复 healthy →「记忆「X」已恢复」，degraded →「记忆「X」部分异常」；持续 down 不重复弹。

- [ ] **Step 5: 自检 + 更新 locale + 运行态验证**

```bash
node --check packages/memory-hub/client.js
```
安装更新后请用户确认：卡片/表单/日志可见且中文正常；docker stop cognee → 图标变红 + toast「失联」一次；docker start cognee → toast「已恢复」；后台切前台立即刷新。

- [ ] **Step 6: Commit**

```bash
git add packages/memory-hub/client.js packages/memory-hub/locale
git commit -m "feat(memory-hub): 连接器面板（卡片/配置/日志/徽标/toast）"
```

---

### Task 7: M1 端到端验收 + README 收尾

**Files:**
- Modify: `packages/memory-hub/README.md`（用途、面板说明、配置项表、验收记录）

- [ ] **Step 1: 跑 spec §14 M1 验收清单**（对照设计稿逐条勾）：
  1. 人为 `docker stop cognee` → 45s 内面板红 + toast 一次；期间正常聊天一轮，对话无任何报错/阻塞（Review Focus #5）。
  2. `docker start cognee` → 50s 内恢复绿 + toast 一次。
  3. `docker stop tdai-proxy` → tdai 卡片红、cognee 不受影响（隔离性）。
  4. 面板打开时轮询 3s 生效（Network 面板或日志确认）；切后台 30s 降频、回前台立即刷新（Review Focus #4）。
  5. `memory_health_report` 在 cognee 停机期间返回 down 报告（agent 可答"记忆正常吗"）。
  6. zh/en 文案齐全，无裸 key。

- [ ] **Step 2: 修掉验收发现的问题（如有），重跑对应单测与运行态验证**

- [ ] **Step 3: 写 README（含验收记录表）并 Commit**

```bash
git add packages/memory-hub/README.md
git commit -m "docs(memory-hub): M1 验收记录与使用说明"
```

- [ ] **Step 4: 汇报**：按 dsh-doc 惯例报告——已验证什么、未验证什么（如浏览器视觉细节依赖用户确认）、M2/M3 计划待写的提示。

## Spec 覆盖对照（自审用）

- §5 三层模型 → Task 2（L1/L2）+ M1 口径约束（L3 展示为"—"）；L3 实现在 M3。
- §7 调度/复测/提示 → Task 4（复测、节流、档位）+ Task 6 Step 4（toast 迁移触发）。
- §9 面板 → Task 6；配置只读/可编辑的 M1 边界 → Task 5 说明 + Task 6 Step 2。
- §10 路由与工具 → Task 5。
- §11 存储布局 → Task 3（state/events）+ Task 5（config.json；queue/ 归 M2）。
- §13 测试策略 1-3 → Task 2/3/4；4 → Task 5 Step 4 + Task 7；5（对比度）→ Task 6 复用 mcp-connectors 守卫方案（其测试思路在验收时人工比对）。

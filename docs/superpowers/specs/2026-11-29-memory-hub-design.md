# 记忆连接器与健康监测（memory-hub）设计稿

- 日期：2026-11-29
- 状态：待用户审阅
- 目标仓库：`dsh-plugins`（新增包 `@wfm-cn/dsh-memory-hub`）
- 关联包：`@wfm-cn/dsh-cognee-memory`（M2 改造其写路径与配置源）

## 1. 背景与问题

用户在 DSH 中并存两套外挂记忆：**cognee**（本地 Docker：API :8000 + Web UI :3000，由 `@wfm-cn/dsh-cognee-memory` 做自动召回/自动捕获/三个工具）与 **tdai**（腾讯 Agent Memory：proxy :8096 / memory-core :8420，由 harness 主链路做每轮注入与写入）。痛点：两套记忆是否"真实生效"完全不可见，故障是静默的，用户必须自己想起来检查。

2026-11-29 现场抓到的活案例（本设计的问题标本）：

| 层次 | 实测 | 现有观测手段可见？ |
|---|---|---|
| L1 进程活着 | tdai 三容器 docker healthcheck 全部 healthy | 可见 |
| L2 服务可用 | `localhost:8096` memory-bridge → HTTP 200 / 0.027s | 探一下才知道 |
| L3 配置地址可达 | agent 侧配方写死的 `172.18.0.4:8096` → 超时（Docker Desktop 容器 IP 主机路由不可达，仅发布端口 localhost 可达） | **完全不可见** |

结论：健康必须分层判定，只盯容器/进程状态是假健康。

另经代码核实，`cognee-memory` 自动捕获的写路径是 `void client.add(...).catch(log('warn'))`——失败仅记一行日志，无重试、无补偿，**这是一条会静默丢记忆的确定病灶**。

## 2. 目标与非目标

### 目标

1. **写入必达（cognee）**：自动捕获与 `cognee_remember` 的写路径具备本地排队 + 指数退避重试 + 恢复自动补写的能力，服务短暂故障期间的记忆一条不丢。
2. **健康可见**：左上角侧栏"记忆"图标（与连接器 `mcp-connectors` 同款交互），点开 `main` 面板页，两套记忆各一张卡片，分层显示健康状态、最近检查/最近成功写入时间、待补写队列深度、最近错误、观测日志流。
3. **异常及时不吓人**：确认失败（防误报复测后）每次都 toast 提示 + 徽标变红；恢复/补写成功也提示；持续故障期间的重复心跳失败只在日志留痕，不重复弹。
4. **可视化配置**：面板内可配置地址、凭据（掩码显示）、开关、探针频率档；配置存宿主侧，凭据永不下发前端。
5. **可扩展**：新记忆工具接入 = 新增一个 provider 适配器（`probe / verifyLastWrite / configSchema`），面板与调度器复用。

### 非目标（本期不做）

- 不做记忆内容的浏览/编辑/删除管理界面（那是另一个产品）。
- 不改 tdai 服务端（memory-core / proxy）；tdai 写路径在主链路手里，本期只能"及时发现"，不能"自动补写"——此边界必须在面板文案中明示。
- 不做跨设备同步、不做 mem0（已有独立包）接入——适配器接口为其留位。

## 3. 已确认的决策（用户拍板）

| 决策点 | 结论 |
|---|---|
| 检查策略 | 分层完整版：T0 真实写入校验+重试队列（核心）/ T1 首轮深检 / T2 低频心跳（轻 10min、中 30min） |
| 提醒方式 | 每次确认失败都提示（toast + 徽标），恢复也提示；带一次即时复测防单次抖动误报 |
| 入口位置 | 左上角侧栏图标 + 主面板页，复刻 `mcp-connectors` 的 `sidebar.panellist` + `main` 模式 |

## 4. 架构总览

新增包 `@wfm-cn/dsh-memory-hub`（平铺结构，与仓库现有包一致：`index.js` 宿主半部 + `client.js` 客户端半部 + `cordis.patch.yml` + `icon.svg` + `locale/` + `test/`）。

```
┌─ 客户端半部 client.js ────────────────────────────────┐
│ sidebar.panellist 图标（红/黄/绿徽标）                │
│ main 面板页：provider 卡片 × N + 配置表单 + 观测日志   │
│ 数据源：轮询 fetch('/memory-hub/status')（同源路由）   │
└──────────────────────┬───────────────────────────────┘
                       │ HTTP（宿主 webServer，无 CORS 问题）
┌─ 宿主半部 index.js ───▼───────────────────────────────┐
│ HealthScheduler 调度器（T1 首轮 / T2 心跳定时器）      │
│ ProviderAdapter 注册表：cognee / tdai（可扩展）        │
│ WriteQueue（cognee WAL 重试队列，M2）                  │
│ 状态存储 + 观测事件流                                  │
│ tools: memory_health_report                            │
│ webServer: /memory-hub/* 路由                          │
└──────────────────────┬───────────────────────────────┘
                       │ fetch（超时受控）
        ┌──────────────┴──────────────┐
   cognee :8000                 tdai proxy :8096
（x-api-key 认证）           （x-tdai-service-id / x-conversation-id）
```

与 `cognee-memory` 的关系（避免双包纠缠）：

- **M1**：hub 完全只读旁观，不碰 `cognee-memory`；探针所需连接参数（baseUrl / dataset / api-key 路径）**读取同一份** `~/.dsh/cognee-memory.json` 与 `~/.dsh/cognee-api-key`。
- **M2（Ruling 2026-11-29 修订：队列归写入所有方）**：写入必达队列实现在 `cognee-memory` 包内（新模块 WAL + 指数退避 30s→2m→10m→30m 封顶 + 恢复补写），理由：写入方与 WAL 生命周期同体、无需跨插件服务契约、cognee-memory 保持独立可用；hub 负责观测（面板展示队列深度）与恢复触发（down→healthy 时调 cognee-memory 的 flush 路由）。`cognee-memory` 配置新增 `captureRetry`（默认 true），置 false 回退旧的 fire-and-forget 直写。
- **M2 配置可编辑**：cognee-memory 对 `~/.dsh/cognee-memory.json` 与 `~/.dsh/cognee-api-key` 增加 fs.watch 防抖热重载（自身设置页与 hub 面板两个写入口都即时生效）；hub 面板 cognee 字段解除只读，POST /config 允许写 cognee 段（深合并落盘同一文件，不覆盖未知键）。

## 5. 三层健康模型

| 层 | 含义 | cognee 判据 | tdai 判据 |
|---|---|---|---|
| L1 地址可达 | 配置的 baseUrl 能否连通 | `GET {baseUrl}/health` 2xx | `POST {baseUrl}/memory-bridge/v3/atomic/search`（limit=1）能建立连接并返回信封 |
| L2 服务可用 | API + 凭证有效、读链路通 | 同上且非 401/403；`POST /api/v1/search`（CHUNKS, topK=1, 只读）成功（404 NoDataError 视为**健康**，语义=空库） | 信封 `code === 0` |
| L3 真实生效 | 真实写入落库了吗 | 写入指纹延迟回读（见 §7） | 写入指纹延迟回读 |

卡片总状态 = 各层最差者；面板每层单独显示（今天"容器全绿但 172.18.0.4 不通"这类断链必须一眼可见）。

状态机（供徽标与提示用）：

- **healthy（绿）**：最近一次 L1+L2 通过，且无待补写积压。
- **degraded（黄）**：L3 未确认（回读未跑/未命中）或队列有条目正在重试（记忆还没落库）。
- **down（红）**：L1 或 L2 确认失败。

## 6. 适配器规格

适配器接口（宿主侧）：

```js
// 每个 provider 一个完全自包含的定义对象（照 mcp-connectors 的注册表模式）
{
  id: 'cognee' | 'tdai',
  label: 'Cognee' | 'tdai 记忆',
  configSchema: [...],          // 面板表单按此渲染
  readConfig(): Promise<cfg>,   // 从配置源读 + 归一化
  probeLight(cfg): Promise<result>,   // L1 (+token)
  probeMedium(cfg): Promise<result>,  // L2，只读
  verifyLastWrite(cfg, fingerprint): Promise<result>, // L3，只读回读
}
```

客户端表单也走注册表：`configSchema` 同时描述面板字段，新增 provider 无需改面板框架代码。

### 6.1 cognee 适配器

- 连接参数：`baseUrl`（默认 `http://localhost:8000`）、`datasetName`、API Key（`~/.dsh/cognee-api-key` 或环境变量 `COGNEE_API_KEY`，请求头 `x-api-key`；**不是 Bearer**——已按现有 `createCogneeClient` 行为核实）。
- L1：`GET /health`（2xx 即过；连接拒绝/超时 → L1 失败）。
- L2：`POST /api/v1/search`，body `{query:'memory-hub ping', searchType:'CHUNKS', datasets:[dataset], topK:1, onlyContext:true}`；HTTP 200 或 404(NoDataError) 均判通过；401 → 判"凭证失效"（重读凭据文件一次后仍 401 才判失败，沿用现有 401 重读逻辑）。
- L3 回读（M3，hub 统一实现，与 tdai 同一引擎）：hub 在 `turn/end` 记录本轮用户消息前 24 字规范化指纹**与该轮会话 id**，默认 120s 后 `POST /api/v1/search`（CHUNKS）查询该指纹，命中任一片段即确认。**Ruling 2026-11-30（真机校准修订）**：cognee 对近重复对话有内容去重（实测 `1 of 1 chunk(s) are already indexed`——两次相似的风格讨论被合并），逐字回读可能永远 miss，故 **cognee 的 L3 miss ⇒ degraded，永不因 L3 自降 down**（down 只由 L1/L2 判定）；degraded 文案注明"内容可能与近期相似对话合并（cognee 去重）或尚未检索到"。

### 6.2 tdai 适配器

- 连接参数：`baseUrl`（默认 **`http://localhost:8096`**，不再用容器 IP——见 §15 环境事实）、`serviceId`（默认 `default`）、`conversationId`（~~探针用当前活跃会话 id；取不到时用固定探针标识 `memory-hub-probe`~~ **Ruling 2026-11-29 作废**：proxy 拒绝未初始化会话（401 session not initialized），固定 id 被实证否定；探针身份 = 运行时跟踪的活跃会话 id，无活跃会话时 L2 返回 `no-session` ⇒ degraded）。
- 请求头：`x-tdai-service-id` + `x-conversation-id`，与现有 memory-bridge 用法一致。
- L1+L2 合并探针：`POST /memory-bridge/v3/atomic/search` body `{query:'cognee', limit:1}`；能连上且信封 `code===0` 即 L1+L2 通过（该调用同时穿过 proxy → memory-core → 向量检索，一次探活覆盖全链路）。
- L3 回读（M3，hub 统一实现，M2 后动工）：hub 在 `turn/end` 记录本轮用户消息前 24 字规范化指纹**与该轮会话 id**，默认 180s 后 `POST /memory-bridge/v3/conversation/search` **限定在该会话内**查询；命中确认；未命中升 degraded 并注明"tdai 写入由主链路负责，未回读到的轮次可能丢失"。**Ruling 2026-11-30（真机校准修订）**：回读必须携带产生指纹的那个会话 id——proxy 的会话身份按会话隔离，跨会话借用身份会被拒（实测 401 session not initialized）。**Ruling 2026-11-30 二次校准**：memory-core 的 BM25 索引对刚写入内容有构建滞后（实测写入 180s 后未命中、稍后可命中）→ tdai 首次未命中后 90s 自动重试一次，仍 miss 才记 degraded。
- **能力边界（面板固定文案）**：tdai 异常期间的新记忆本插件无法补写（写路径在 harness 主链路），只能提示尽快检查 tdai 服务。

## 7. 调度与防误报

| 任务 | 触发 | 内容 | 默认 |
|---|---|---|---|
| T0 写入校验 | 每次真实写入 | 受理→记指纹→延迟回读（L3）；失败→入队重试 | 常开 |
| T1 首轮深检 | 每会话第一轮（`session/event` 会话起点判定）+ 面板打开时 | L1+L2+L3 全跑 | 常开 |
| T2 轻心跳 | 定时 | L1 + 凭证有效性 | 10 分钟 |
| T2 中心跳 | 定时 | L2 只读探针 | 30 分钟 |

- 所有探针**异步、带超时（轻 3s / 中 10s / 回读 15s）、绝不阻塞 `system-prompt/assemble`**（沿用 cognee-memory 召回 3s 超时的先例）。LLM 类操作（cognify / GRAPH_COMPLETION）永不进入定时探针。
- **确认失败**：首次失败后 30s 内即时复测一次，连续两次失败才升级为"确认失败"（防单次网络抖动误报）。
- **提示事件**（每次都提示，toast + 徽标，恢复时也提示）：①每次新的确认失败；②队列补写每次尝试仍失败（=这条记忆仍未落库，必须每次都报）；③恢复 healthy / 补写成功。同一次持续故障期间的心跳复测失败**不重复 toast**（同一故障的重复测量，只在观测日志留痕）。
- 定时器生命周期挂在插件 `ctx.effect` 清理上；多会话并存时 T1 以"任意会话首轮"触发一次而非每会话各跑一遍。
- **探针频率档定义**（面板可配，per-provider）：`off` = 仅 T0+T1，不跑心跳；`eco` = 轻 30 分钟 / 中 60 分钟；`standard` = 轻 10 分钟 / 中 30 分钟（**默认**，即 §3 拍板值）；`frequent` = 轻 5 分钟 / 中 15 分钟。

## 8. 写入必达队列（M2，cognee 专用）

- 存储：`~/.dsh/cognee-memory-queue/cognee.jsonl`，每行一条 `{id, text, createdAt, attempts, nextAttemptAt, lastError}`；写入前先落盘（WAL 语义），成功后移除。（11-30 修订：队列归 cognee-memory 所有，见 §4 修订。）
- 流程：`enqueueWrite('cognee', text)` → 立即尝试 `client.add` → 成功即登记 L3 指纹并从队列移除；失败留在队列，退避 30s → 2m → 10m → 30m（封顶，不放弃、无上限重试）；每次探针由 down 转 healthy 时立即 flush 一轮。
- cognify 补跑：沿用现有 5 分钟冷却 + 后台触发逻辑，随队列 flush 一并执行，失败只影响图谱质量不影响数据在库。
- `cognee_remember` 工具与自动捕获的返回文案区分三种：已入库 / 已排队待补写（附队列深度）/ 提交失败（不应出现——入队本身失败才到这级）。

## 9. 客户端面板（client.js）

- 入口：`sidebar.panellist` 注册"记忆"图标（新 `icon.svg`），徽标叠加红/黄圆点（映射 §5 状态机，取所有启用 provider 的最差状态）。
- 面板页（`main` 槽位，页面骨架、Tab/卡片/表单样式复刻 `mcp-connectors` 既有视觉与主题对比度守卫方案）：
  - **卡片 × N**（cognee / tdai 各一）：状态点 + 分层明细（L1/L2/L3 各自 ✓/✗/—）、最近检查时间、最近成功写入时间、待补写队列深度、最近错误摘要、「立即体检」按钮、启用开关。
  - **配置表单**（卡片内折叠）：cognee——baseUrl / dataset / API Key（掩码显示，可改写回 `~/.dsh/cognee-api-key`）/ autoRecall / autoCapture / autoCognify / 探针频率档（关/省/标准/高频）；tdai——baseUrl / serviceId / conversationId 策略 / 启用 / 探针频率档。字段由 `configSchema` 驱动渲染。
  - **观测日志流**：每次检查/写入/补写/状态变化一行（时间、provider、事件、耗时、结果），本地滚动保留 200 条。
- 数据流：客户端不做任何探测，只轮询宿主路由（面板打开时 3s 一次，关闭后 30s 一次降频拿徽标状态；浏览器后台节流可接受，回前台即刷新）。
- 文案走 locale（zh-CN 默认，en 兜底），与仓库现有包一致。

## 10. 宿主路由与工具（webServer + tools）

`webServer.register({ kind:'prefix', path:'/memory-hub', handler })`（模式照抄 cognee-memory）：

| 路由 | 方法 | 作用 |
|---|---|---|
| `/status` | GET | 全部 provider 当前状态 + 徽标聚合 + 队列深度（徽标轮询用，轻量） |
| `/status/detail` | GET | 含分层明细 + 最近 200 条观测日志 |
| `/check` | POST | 手动触发指定 provider 全层深检 |
| `/config` | GET/POST | 读/写各 provider 配置（归一化后落盘；POST 后热生效，无需重启插件） |
| `/queue` | GET / `flush` POST | 查看待补写队列 / 手动立即补写 |

工具：`memory_health_report`（无参数或 `provider` 过滤）——返回纯文本报告（各 provider 状态、最近检查/写入、队列积压、最近错误），供 agent 在用户问"记忆正常吗"时调用；同一份状态数据，UI 与工具不维护两套逻辑（对齐 dsh-doc user-actions 原则）。

## 11. 存储布局

```
~/.dsh/memory-hub/
  config.json       # hub 自身配置：各 provider 启用/探针频率档、tdai 连接参数（bundle config 为默认值层）
  state.json        # 各 provider 最近检查结果、状态机当前值（重启后恢复徽标）
  events.jsonl      # 观测日志（滚动 200 条）
~/.dsh/cognee-memory-queue/cognee.jsonl# 写入必达队列（WAL，M2 启用；归 cognee-memory 所有，见 §4 修订）
~/.dsh/cognee-memory.json   # cognee 连接配置（唯一数据源，M2 起 hub 为唯一读写入口）
~/.dsh/cognee-api-key       # cognee 凭据（沿用，不动格式）
```

凭据不再新增存储位；tdai 无凭据（proxy 注入身份）。

## 12. 错误处理与性能护栏

- 探针异常一律 catch → 记观测日志 → 升级状态机；任何探针失败不得抛出到对话主链路。
- hub 自身崩溃/未加载时：`cognee-memory` 回退直连（M2 的 `writeViaHub` 开关），观测缺失但功能不残废。
- 队列 flush 并发上限 1（串行补写），避免恢复瞬间打爆 cognee。
- state/events 写盘失败（磁盘满等）只降级为内存态 + warn，不影响探针。

## 13. 测试策略

1. **适配器单测**（照 `createCogneeClient` 导出模式，脱离 DSH 运行时）：node:test 起本地 mock HTTP 服务，剧本覆盖——健康 200 / 401 凭证失效重读 / 404 NoDataError 判健康 / 连接拒绝 / 超时 / 恢复。
2. **队列单测**：断服→入队→退避推进→恢复→补写成功→WAL 清空的完整剧本；进程重启后从 WAL 恢复队列。
3. **状态机单测**：确认失败（复测逻辑）、提示事件触发矩阵、绿/黄/红迁移。
4. **端到端（真实容器）**：验收四证——面板可见徽标与卡片、`memory_health_report` 工具可调用、cognee/tdai 服务端日志见探针请求、人为停掉 cognee 容器制造故障→面板变红+toast→记忆入队→重启容器→自动补写并回读确认。
5. **主题对比度**：沿用 mcp-connectors 的颜色守卫测试思路对新增表面做对比度断言。

## 14. 里程碑与验收

| 期 | 内容 | 验收标准 |
|---|---|---|
| M1 观测版 | hub 新包：适配器(cognee/tdai) + 调度 + 面板 + 工具 + 路由；完全只读，不动 cognee-memory | 面板实时反映真实状态（含人为停容器剧本）；`memory_health_report` 可用；对对话延迟零影响 |
| M2 必达版 | cognee 写路径接入队列（自动捕获 + cognee_remember）；配置源统一到 hub | 停 cognee 期间聊 3 轮→恢复后 3 轮全部补写成功且回读确认；`writeViaHub=false` 可回退旧行为 |
| M3 打磨 | tdai L3 回读、防误报复测、观测日志完善、badge 细节 | 按 §7 提示矩阵逐条验收；172.18.0.4 类地址故障在面板 L1 层可见 |

## 15. 环境事实（2026-11-29 实测，探针默认值依据）

- Docker Desktop（本机引擎），容器 IP（172.18.0.x）**主机不可路由**，发布端口 `localhost:{8000,8096,3000,11434,8420}` 可达。
- cognee API 鉴权 = `x-api-key`（`~/.dsh/cognee-api-key`），Bearer 无效；`GET /health` 存在。
- tdai memory-bridge 在 `localhost:8096`，请求头 `x-tdai-service-id` + `x-conversation-id`；容器 healthy ≠ 地址可达。
- cognee `add` 后未 cognify 的内容 CHUNKS 检索可见（切片即入向量库）；cognify 走 LLM（MiniMax-M3.1-Flash），永不入定时探针。
- agent 侧 tdai 工具配方目前写死 `172.18.0.4:8096`（来源 tdai 侧注入模板）——本设计探针默认 localhost；配方地址的修正属 tdai 侧配置，不在本包范围，M3 后单独处理。

## 16. 开放问题（实现前需在计划中落实）

1. `sidebar.panellist` / `main` 槽位的注册细节以 `mcp-connectors/client.js` 为活样本照抄（已确认可行），首次跑通后用宿主运行态核验槽位 props。
2. tdai `conversation/search` 的查询匹配语义需实测校准（指纹取句前 24 字是否稳定命中；不命中阈值如何调）。
3. 浏览器后台 tab 的 timer 节流会拖慢徽标轮询——接受（状态以宿主为准），回前台立即强制刷新一次。
4. M2 配置源切换时，`cognee-memory` 设置页保存路径改为代理写 hub，需保证旧文件格式兼容（直接沿用现有 JSON 字段，不迁移）。

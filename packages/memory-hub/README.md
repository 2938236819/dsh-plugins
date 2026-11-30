# @wfm-cn/dsh-memory-hub

记忆连接器中心（M1 观测版）：左上角侧栏「记忆」入口，用一张连接器风格的面板盯着 cognee 与
tdai（TencentDB Agent Memory）两套外挂记忆——它们还活着吗、能用吗、离「真的记住」还差多远。

M1 只观测：不写入、不改动任何一套记忆服务，也不改它们的配置。

## 面板能干什么

| 能力 | 说明 |
|---|---|
| 分层状态 | **L1 地址可达** / **L2 服务可用** / **L3 真实生效**（M3 已启用：✓ 绿「已确认落库」/ ✳ 黄「未检索到」/ — 灰「未启用」）。卡片总状态取各层最差者：正常 / 部分异常 / 失联 |
| 时间与错误 | 最近检查时间、最近成功时间（L1/L2 探针通过，或 L3 回读确认落库）、最近错误摘要 |
| 观测日志 | 每次探测与状态迁移一行（时间、层、code、耗时、结果），滚动保留 200 条 |
| 立即体检 | 卡片内按钮，对该 provider 跑一次 L1+L2 深检；也可让模型调工具 `memory_health_report` 代查 |
| 启用与频率 | 每 provider 独立启用开关 + 探针频率档（off / eco / standard / frequent） |

客户端不做任何探测，只轮询宿主；宿主路由前缀 `/memory-hub`（`/status`、`/status/detail`、
`/check`、`/config`），面板打开时 3 秒一次、关闭后降频。

## 检查策略

| 任务 | 触发 | 内容 | 默认 |
|---|---|---|---|
| T0 真实写入校验 | 每次真实写入后 | 记指纹 → 延迟回读（L3） | M3 已接入 |
| T1 首轮深检 | 会话首轮（`turn/start`）；打开面板时自动触发一次全量深检（无需手动重测，也要当场新鲜数据） | L1 + L2（L3 由 T0 写入回读单独覆盖） | 常开 |
| T2 心跳 | 按频率档定时 | 轻探（L1）/ 中探（L2） | standard：轻 10 / 中 30 分钟 |

频率档（per provider，面板可改）：

| 档 | 轻探 L1 | 中探 L2 |
|---|---|---|
| `off` | 不跑心跳（仅 T1） | 不跑心跳（仅 T1） |
| `eco` | 30 分钟 | 60 分钟 |
| `standard`（默认） | 10 分钟 | 30 分钟 |
| `frequent` | 5 分钟 | 15 分钟 |

- **防误报**：首次失败不当真，30 秒后复测一次；连续两次失败才算「确认失败」并置为失联。
- **提示只在状态迁移时弹**：`down`（确认失联）/ `recover`（恢复）/ `degraded`（部分异常）各弹一次；
  同一故障期间的重复心跳失败只写观测日志，不重复弹。
- 多会话并存时深检按「任意会话首轮」合并触发（30 分钟节流窗），不按会话各跑一遍。
- 探针零 LLM 成本：只发 `/health`、只读 search 这类轻请求；cognify 一类走 LLM 的操作永不进定时探针。

### L3 写入回读（M3 已启用）

L3 回答的是「你真正写进去的那条记忆，能不能被检索回来」——L1/L2 只能证明服务活着。

- **怎么测**：会话每轮结束（`turn/end`）记一条用户消息指纹（折叠空白 + 小写 + 前 24 字符），
  延迟后调各 provider 的只读检索接口回读：cognee 120s（CHUNKS 向量检索）、tdai 180s
  （`memory-bridge` conversation/search）。指纹命中即 `confirmed`。全程零 LLM，不写任何记忆。
- **三种显示**（面板 L3 行）：✓ 绿「已确认落库」= 回读命中；✳ 黄「未检索到」= 回读未确认——
  检索成功但没命中指纹（可能尚未 cognify 收敛，也可能写入丢失），或回读请求本身失败；具体原因看行内
  `code · detail` 摘要。语义后果：L3 miss 一律只 `degraded`，不判 `down`（cognee 对近重复对话做内容去重合并，逐字指纹可能永远检索不到——2 连 miss ⇒ down 会持续误报，实测依据见 task-4-report；`down` 只由 L1/L2 判定；其它失败亦只 `degraded`，
  且只有 miss 计入 streak），tdai 单次 miss 即 `degraded`；— 灰「未启用 / 未启用（无会话身份）」=
  该 provider 不支持回读，或还没有活跃会话身份，不计失败、不推进 streak。
  **红只留给 L1/L2 失联**，L3 的「未检索到」不染色成红。
- **卡片小字**：每张卡片在 L1/L2/L3 三行下方有一行说明，解释 L3 的语义（读不到时先看这行）。
- 同一 provider 新指纹覆盖旧 pending；hub 重启后 pending 作废（回读结论落盘，历史结论仍可见）。

## 配置项

hub 自身配置落盘 `~/.dsh/memory-hub/config.json`（`cordis.patch.yml` 只是默认值层；面板保存后写这个
文件并热生效，不需要重启 DSH）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `providers.cognee.enabled` | `true` | 是否对 cognee 探活 |
| `providers.cognee.tier` | `standard` | 探针频率档 |
| `providers.tdai.enabled` | `true` | 是否对 tdai 探活 |
| `providers.tdai.tier` | `standard` | 探针频率档 |
| `providers.tdai.baseUrl` | `http://localhost:8096` | tdai proxy 地址（写容器 IP 主机不可路由） |
| `providers.tdai.serviceId` | `default` | `x-tdai-service-id` 请求头取值 |
| `providers.tdai.apiKey` | `''` | 可选鉴权 key：非空时所有 tdai 请求带 `Authorization: Bearer <key>`，空 = 不发鉴权头（默认，零回归）。面板「API Key（可选）」只写不回显：`GET /config` 只给掩码 `apiKeyHint`，绝不下发明文 |

cognee 连接参数在 M1 **只读**：探针每次重读 `~/.dsh/cognee-memory.json` 与 `~/.dsh/cognee-api-key`
（key 轮换即生效）。要改地址/数据集/凭据请去 Cognee 设置页；面板与 `GET /memory-hub/config`
只下发掩码，不含明文 key。所有探针零 LLM 成本。

> **tdai 鉴权头是前瞻能力**：头格式按 Bearer 约定（`Authorization: Bearer <key>`）。tdai proxy
> 目前不强制鉴权（不带 key 也能通），若其实际鉴权方案不同（如自定义头名 / query 参数 / HMAC），
> 需调整 `packages/memory-hub/adapters.js` 里 `authHeaders` 的构造。

## 行为说明（边界先说清）

- **tdai 写路径在主链路，不在本插件手里。** hub 只能「及时发现」，不能自动补写；tdai 故障期间
  产生的新记忆需要服务恢复后由主链路处理（M2 的必达队列只覆盖 cognee）。
- **tdai L2 需要活跃会话身份。** 应用刚重启、还没在任何会话里发过消息时，卡片显示
  「降级 — 暂无活跃会话身份」，此时不发请求；打开任一会话发一条消息即自动恢复。
- **服务刚重启的头几秒，L2 可能报瞬时 `fetch failed`**（上游容器预热），下一轮探针自愈；
  这类单次抖动会被 30 秒复测吞掉，不会误报。

## M1 验收记录

2026-11-29 实测（本机 Docker Desktop，真实容器停机/重启）：

| 剧本 | 结果 |
|---|---|
| 停 cognee 容器 | 立即体检时进程仍在优雅期 → 30s 复测确认 → `down`（unreachable: fetch failed），聚合失联；告警延迟 ~35–40s 即复测确认的设计行为 |
| 重启 cognee 后 15s | 深检恢复 `healthy`，产生 `recover` 事件 |
| 停 tdai-proxy | tdai `down`，同期 cognee 全程 `healthy`（两 provider 隔离） |
| 重启 tdai 后 9s | 首次深检 L2 瞬时 `fetch failed`（上游预热窗口，如实上报） |
| 再 5s | 自愈 `healthy`，无需人工干预 |
| `GET /memory-hub/config` | 只返回 apiKey 掩码，无明文 |
| 全包测试 | 84 项通过（`node --test packages/memory-hub/test/*.test.mjs`） |

## M3 验收记录

**真机校准中。** L3 回读已随本分支交付（引擎、状态机、面板渲染均已实现并有单测覆盖），
真机联动验收数据（真实对话一轮 → 120s/180s 后两 provider L3 状态、连续 miss 置 `down` 的实测延迟等）
待真机校准完成后补录，此处不预填结论。

## 路线图

- **M2 必达版**：cognee 写入必达队列（WAL + 指数退避 + 恢复自动补写），配置源统一到 hub。
- **M3 打磨**：L3 真实生效的回读校验（写入指纹延迟回读）+ 面板 L3 状态渲染（✓ 已确认落库 /
  ✳ 未检索到 / — 未启用）——**已随本分支交付**；真机验收数据待校准后补入上面的验收记录。
- 终审后的 polish 项：按评审清单逐条处理。

## 已知小问题

- 频率下拉里用键盘方向键会逐档提交（终态正确，只是每档都发一次保存）；
  tdai 的 `conversationId` 配置字段暂为死配置（探针身份恒取运行时会话 id，
  取不到时用 `memory-hub-probe`）。

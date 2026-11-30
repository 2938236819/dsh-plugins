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
| 全包测试 | 153 项通过（`npm test`；M1 时点为 84，M2/M3 增至 153） |

## M2 验收记录（写入必达，真实事故演练）

2026-11-30 实测：`docker stop cognee` 注入停机故障，停机期间真实对话一轮：

| 剧本 | 结果 |
|---|---|
| 停机期间 turn/end 捕获 | 旧版会静默丢；队列 **WAL 落盘接住**（`~/.dsh/cognee-memory-queue/cognee.jsonl` 出现待补写条目） |
| 面板 | cognee 卡变红 + 观测日志记录 `down` / 补写事件 |
| `docker start cognee`（15s healthy） | 队列退避重试链自动补写 → **WAL 清零**，cognee 日志 `POST /api/v1/add 200` |
| 深检 | cognee 恢复 `healthy`，聚合回绿 |

## tdai 服务端事件记录（2026-11-30，非本插件缺陷，插件如实上报）

| 时间线 | 事件 | 处置 |
|---|---|---|
| ~12:29 | 用户在面板误填 Bearer key → tdai 全部请求 401「信封无效」 | 清空 `tdai.apiKey` 即恢复该层（UI 暂无法清 key，走 API 清空；M1.1 改进项） |
| ~12:34 | `start-proxy.sh` 重启 tdai 栈（config.yaml 再生成） | **proxy-state 绑定存储被清**：仅剩新会话绑定，旧会话绑定丢失 |
| 12:29 起 | memory-bridge 对 `session-2398637f…` 40101「cannot derive identity」；其它会话正常；全部容器重启无效 | 根因：元数据按实例分库，桥实例库 `tdai_metadata_memory-bridge` 被重建为空库（真实身份数据在 `tdai_metadata_default`） |
| 修复 | 停 proxy → `VACUUM INTO` 把 default 实例身份数据复制到桥实例库（空库备份 `.bak-empty-20261130`）→ 起 proxy | 桥接请求恢复 200，面板回绿 |
| 13:49 起 | **MiniMax Token Plan 额度耗尽**（错误码 2056，已失败 1905+ 次）——tdai 的 L2 记忆抽取/技能提取全停 | 待充值/升级后自动恢复；主链路注入与 L0 记录不受影响 |

**运维备注（绑定丢失恢复法）**：若 `start-proxy.sh` 重启栈后面板 tdai 显示「未启用（无会话身份）」以外的失联，检查 proxy 容器内
`/home/app/.memory-tencentdb/proxy-state/nottl/default/<sessionId>/binding.json` 是否存在；丢失时按 schema 手工重建（字段值可从 proxy 日志的 `tdai-recorder:write-l0` 行取），无需重启 proxy（桥按请求实时读文件）。

## M3 验收记录

2026-11-30 真机校准实测：

| 剧本 | 结果 |
|---|---|
| cognee L3（120s 回读） | 真实对话后 **`confirmed` 命中片段（返回 1 条）**——写入→指纹→回读→命中全链路闭环 |
| tdai L3（180s 回读） | 首轮暴露会话身份污染（子代理会话覆盖 `activeSessionId`）→ 修复为**限定产生指纹的会话**；proxy 绑定恢复后待真实会话再验证 |
| cognee 近重复对话 | cognee 内容去重会合并相似条目（日志 `already indexed and will not be embedded again`）→ L3 诚实显示 `miss` ⇒ **degraded（永不因 L3 自降 down，down 只由 L1/L2 判定）** |
| tdai no-session | 不覆盖 L3 已知结果（保持 confirmed/—），只记观测事件 |

## 路线图

- ~~M2 必达版~~：**已随本分支交付**（队列 + captureRetry 回滚开关）。
- ~~M3 L3 回读~~：**已随本分支交付**（引擎 + 面板渲染 + 会话限定）。
- 后续 polish：频率下拉键盘逐档提交；tdai.apiKey 的 UI 清空入口；locale parity 单测；state 测试 tmp-dir 偶发 flake（rm 与异步写盘竞态，1/24）。

## 已知小问题

- 频率下拉里用键盘方向键会逐档提交（终态正确，只是每档都发一次保存）；
- tdai `apiKey` 的 UI 无法清除已存 key（空=不改；清空需 `POST /config {hub:{providers:{tdai:{apiKey:''}}}}`）；
- tdai 探针身份自动取活跃会话——多会话并行时以最后活跃者为准；
- 详见上方「tdai 服务端事件记录」与「运维备注」。

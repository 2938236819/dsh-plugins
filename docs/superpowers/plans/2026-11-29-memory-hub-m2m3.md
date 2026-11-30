# Memory Hub M1.1 + M2（必达）+ M3（回读）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 补完记忆连接器剩余里程碑：M1.1 三小修 → M2 写入必达（cognee 静默丢记忆病根）→ M3 L3 写入回读校验（"真实生效"可见）。

**Architecture:** M2 队列归写入所有方（cognee-memory 包内 WAL 模块，hub 只做观测与面板展示——Ruling 见 spec §4 修订）；M3 由 hub 统一实现（turn/end 记录用户消息指纹 → 延迟回读 search，两 provider 同一引擎），不改 cognee-memory。客户端仅做展示层升级。

**Tech Stack:** 同 M1（Node ESM 纯 JS、node:test、零新增运行时依赖；fs.watch 用于配置热重载）。

**Spec:** `docs/superpowers/specs/2026-11-29-memory-hub-design.md`（已按 2026-11-29 Ruling 修订 §4/§6.1/§6.2/§8）。

## Global Constraints

- 沿用 M1 全部约束：探针超时 light 3000 / medium 10000；所有新代码路径整体 try/catch 不抛入对话主链路；凭据掩码下发；locale zh/en 集合一致；tdai 默认 `http://localhost:8096` 禁容器 IP；测试显式列文件（`npm test` script）。
- **队列铁律**：WAL 先落盘再尝试 add；add 成功后才移除 WAL 行；同一队列串行补写（并发 1）；重试退避 30s→2m→10m→30m 封顶、不放弃；WAL 写失败时 submit 返回 `failed`（唯一允许丢的路径，须在返回文案明示）。
- **回滚开关**：`cognee-memory` 新增 `captureRetry`（默认 true）——false 时自动捕获与 `cognee_remember` 回退旧 fire-and-forget 直写。
- **独立可用**：cognee-memory 不依赖 hub 存在（不注册/不注入跨插件服务，不 await hub 路由）；hub 不在 M2 改 cognee-memory 的任何文件（watch 热重载发生在 cognee-memory 包内）。
- **配置写安全**：hub 写 `~/.dsh/cognee-memory.json` 必须深合并保留未知键（只动 `baseUrl`/`datasetName` 两键）；cognee-memory 的 fs.watch 防抖 300ms + 内容 hash 不变不重载。
- **L3 引擎铁律**：指纹提取为纯函数并导出；`turn/end` 且 `reason?.kind !== 'completed'` 不记指纹；L3 定时器纳入 ctx.effect 清理；no-session/无指纹窗口绝不阻塞或抛出；L3 探针只读。
- L3 判定规则：L3 miss 一律 degraded（cognee 去重实测，见 spec §6.1 11-30 修订），down 只由 L1/L2 判定。
- 每个任务收尾 `npm test` 全绿（当前基线 84 用例）。

## Review Focus

1. **WAL 崩溃窗口**：add 成功后、WAL 行移除前崩溃 → 重放补写会产生重复记忆条目。可接受（cognee append-only，重复 Mild），但测试必须文档化该行为，重放去重不做（YAGNI）。
2. **watch 重入**：cognee-memory 自己设置页保存 → writeSettingsFile → fs.watch 触发 reload → 再读同内容。防抖 + 内容 hash 必须让这次 reload 变成 no-op，且不得与 apply 时那次异步加载竞态覆盖更新值。
3. **hub 写 cognee 段并发**：hub POST /config 写文件与 cognee-memory watch 读文件并发——最终内容一致即可（写前读改写，串行即可），测试覆盖"保留未知键"。
4. **turn 指纹条件**：`reason?.kind !== 'completed'` 的 turn/end 不记指纹；user 消息为空/超短（<8 字符）不记。
5. **L3 定时器泄漏**：dispose 时所有 pending verify setTimeout 清空；同 provider 新指纹到达时旧定时器作废（最新指纹覆盖）。

---

### Task 1: M1.1 三小修

**Files:**
- Modify: `packages/memory-hub/index.js`（POST /check 未知 provider → 400）
- Modify: `packages/memory-hub/client.js`（tdai conversationId 输入框只读 + 说明；toast 称呼映射 locale label）
- Modify: `packages/memory-hub/test/index-hooks.test.mjs`（/check 400 断言）
- Modify: `packages/memory-hub/locale/zh.json`、`en.json`（conversationId 只读说明 key，如需）

**Interfaces:**
- Consumes: 现有 `/check` 路由、`diffAndNotify`、DICTS（providerCognee/providerTdai key 已存在）。
- Produces: `/check` 对未知 `provider` 值返回 400 `{error:'unknown provider'}`（合法值 `'cognee'|'tdai'|缺省`）；toast 文案中的 `{name}` 用 locale 显示名（Cognee 记忆库 / TencentDB Agent Memory）而非原始 id；tdai conversationId 输入框 `disabled` + 小字说明「探针身份自动取自活跃会话，此字段暂不生效」。

- [ ] **Step 1: 写失败测试**（index-hooks）：POST /check body `{provider:'nope'}` → 400。Run: `cd packages/memory-hub && node --test test/index-hooks.test.mjs`，Expected: FAIL
- [ ] **Step 2: 实现 index.js 400 分支**（在 wanted 过滤处校验）
- [ ] **Step 3: client.js 两处**：tdai conversationId 输入框加 `disabled`（值显示配置值）+ hint 文案走 locale；`diffAndNotify` 的 name 参数改传显示名（由调用处把 id 映射为 `t('providerCognee')/t('providerTdai')`）
- [ ] **Step 4: `node --check client.js` + locale key 集合一致 + `npm test` 全绿**
- [ ] **Step 5: Commit** `fix(memory-hub): M1.1 三小修（/check 400、conversationId 只读、toast 称呼）`

---

### Task 2: M2-a cognee-memory 写入必达队列

**Files:**
- Create: `packages/cognee-memory/cognee-queue.js`
- Create: `packages/cognee-memory/test/cognee-queue.test.mjs`
- Modify: `packages/cognee-memory/index.js`（capture/remember 走队列；captureRetry 配置；/cognee-memory/queue 路由；state() 增 queue 信息）
- Modify: `packages/cognee-memory/package.json`（files[] 增 cognee-queue.js）

**Interfaces:**
- Produces:
```js
// cognee-queue.js
export function createCogneeWriteQueue(opts)
// opts: { queueFile, addFn: (text)=>Promise, backoffMs=[30000,120000,600000,1800000], timers?, onAttempt?({id,ok,attempts,error}) }
// → { submit(text): Promise<'written'|'queued'|'failed'>, flush(): Promise<number>, size(): number, dispose(): void }
//   submit: WAL append（先落盘）→ 立即 addFn → ok: 移除 WAL 行 + onAttempt(ok) → 'written'
//                                  → fail: 保留行 + 调度退避重试（串行，同队列在途防抖）→ 'queued'
//   重试链：setTimeout(backoffMs[min(attempts-1, last)]) → addFn → ok 移除+onAttempt(ok)；fail attempts++ 重新调度（封顶不放弃）
//   dispose: 清定时器 + 冲刷待写 WAL
//   构造时从 queueFile 恢复未完成条目并自动续跑重试链（重启自愈）
// index.js: settings.captureRetry（DEFAULTS 增 true，normalizeSettings toBool）；capture/remember 改：
//   captureRetry && queue ? queue.submit(text)（按结果返回三态文案）: 旧 client.add fire-and-forget
//   webServer 增：GET /queue → {size, lastError}；POST /flush → {flushed: n}
//   state() 增 queue: {size, lastError}
```
- 测试剧本（node:test + 注入 timers + 临时目录）：①立即成功→'written' 且 WAL 清空；②add 拒网→'queued'→手动推进退避→add 恢复→自动补写→WAL 清空；③连续失败退避封顶不放弃；④进程重启恢复（新实例从同 queueFile 续跑）；⑤WAL 写失败→'failed'；⑥dispose 清定时器；⑦串行并发 1（同时 submit 两条→逐条补写）。

- [ ] **Step 1: 写 mock addFn + 失败测试（七剧本）** → FAIL
- [ ] **Step 2: 实现 cognee-queue.js** → 全绿
- [ ] **Step 3: index.js 集成**（captureRetry 三态文案：已入库 / 已排队待补写（附队列深度）/ 提交失败）+ test/index 或新 test/capture-integration.test.mjs 覆盖 captureRetry=false 回退旧路径
- [ ] **Step 4: `npm test` 全绿（≥基线 84+新增）**
- [ ] **Step 5: Commit** `feat(cognee-memory): 写入必达队列（WAL+退避补写）`

---

### Task 3: M2-b 配置热重载 + hub 面板 cognee 可编辑

**Files:**
- Modify: `packages/cognee-memory/index.js`（apply 时对 `SETTINGS_FILE` 与 `DEFAULT_CREDENTIAL_FILE` 挂 fs.watch：防抖 300ms + 内容 hash 不变不重载；重载逻辑复用 apply 的 stored 合并路径）
- Create: `packages/cognee-memory/test/hot-reload.test.mjs`
- Modify: `packages/memory-hub/index.js`（POST /config 支持 `cognee:{baseUrl,datasetName}`：读 cognee-memory.json → 仅深合并两键 → 写回；GET /config 的 cognee 段增 `editable:true`；body.cognee.apiKey 存在时写 `~/.dsh/cognee-api-key`）
- Modify: `packages/memory-hub/client.js`（cognee 三字段解除只读，提交走 POST /config 的 cognee 段；hint 文案更新为「修改后自动热生效」；locale 同步）
- Modify: `packages/memory-hub/test/index-hooks.test.mjs`（POST /config cognee 段：文件被深合并、未知键保留、坏 JSON 起点也能写）

- [ ] **Step 1: cognee-memory 热重载失败测试**（写临时 settings 文件 → apply → 改文件内容 → 防抖后断言 settings.baseUrl 更新 + client 重建；内容 hash 相同 → 不触发）→ FAIL
- [ ] **Step 2: 实现 fs.watch 防抖重载**（注意 dispose：ctx.effect 内关闭 watcher；watch 失败（平台不支持）降级为轮询 5s 或静默跳过，不抛出）
- [ ] **Step 3: hub 侧失败测试**（POST /config cognee 段 → 断言文件深合并保留未知键、坏 JSON 起点可写）→ 实现 → 绿
- [ ] **Step 4: client.js cognee 字段启用 + locale 更新 + `node --check`**
- [ ] **Step 5: `npm test` 全绿；Commit** `feat(memory-hub): cognee 配置热重载与面板可编辑`

---

### Task 4: M3-a hub L3 回读引擎

**Files:**
- Modify: `packages/memory-hub/adapters.js`（两适配器增 `verifyLastWrite(cfg, fingerprint): Promise<ProbeResult>`，code 枚举增 `'confirmed'|'miss'`，layer `'L3'`）
- Create: `packages/memory-hub/l3.js`（指纹引擎）
- Modify: `packages/memory-hub/state.js`（markL3：L3 confirmed ⇒ ok:true 不影响 healthy；miss ⇒ cognee 连续 2 次 down / tdai degraded；streak 内部计数）
- Modify: `packages/memory-hub/index.js`（session/event turn/end 接线 + 组装 l3 引擎）
- Modify: `packages/memory-hub/test/*`（各文件补用例）

**Interfaces:**
```js
// adapters.js（两适配器各增）
// verifyLastWrite(fingerprint): Promise<ProbeResult & {layer:'L3', code:'confirmed'|'miss'}>
//   cognee: POST /api/v1/search CHUNKS topK=3 query=fingerprint → 命中=任一片段 normalize 后 includes(fingerprint)
//   tdai: POST /memory-bridge/v3/conversation/search body {query:fingerprint, limit:3} → 命中=任一 message content includes(fingerprint)
// l3.js
export function fingerprintOf(text)   // 纯函数：collapse 空白 + 小写 + 截前 24 字符
export function createL3Tracker({ state, adapters, timers, delays={cognee:120000, tdai:180000}, onEvent })
// → { recordTurn(text, at=Date.now()), dispose() }
//   recordTurn: 对每个 enabled provider 记 pending 指纹（新指纹覆盖旧 pending 并清旧定时器）→ delays[id] 后 verify：
//     verify 命中 → state.markL3(id,{ok:true, code:'confirmed', detail})；未命中 → markL3 miss（streak 规则在 state 内）
//     no-session（tdai）→ markL3 ok:'—' 不计 streak
// state.js: markL3(id, {ok, code, at, detail}) → layers.L3 更新 + 状态规则：
//   cognee: 连续 miss≥2 ⇒ down；单次 miss ⇒ degraded；confirmed ⇒（L1/L2 ok 时）healthy
//   tdai: miss ⇒ degraded；confirmed ⇒ healthy
```
- 测试：fingerprintOf 纯函数（空白折叠/截断）；记录→延迟→verify 命中/未命中路径（注入 timers）；cognee 2 连 miss ⇒ down；tdai 单次 miss ⇒ degraded；新指纹覆盖旧 pending（旧定时器作废）；dispose 清 pending；reason 非 completed 不接线由 index 保证（index-hooks 测）。

- [ ] **Step 1: 各文件失败测试** → FAIL
- [ ] **Step 2: 实现**（adapters verifyLastWrite → l3.js → state markL3 → index 接线）
- [ ] **Step 3: `npm test` 全绿；Commit** `feat(memory-hub): L3 写入回读引擎（turn/end 指纹 → 延迟校验）`

---

### Task 5: M3-b 面板 L3 渲染 + README

**Files:**
- Modify: `packages/memory-hub/client.js`（L3 行渲染升级：confirmed ✓ 绿「已确认落库」/ miss ✳ 黄「未检索到(待cognify/可能丢失)」/ '—' 灰「未启用」；卡片小字说明 L3 语义）
- Modify: `packages/memory-hub/locale/zh.json`、`en.json`（L3 相关 key）
- Modify: `packages/memory-hub/README.md`（L3 启用说明 + M3 验收记录占位，验收数据由 controller 在 Task 6 后补充）

- [ ] **Step 1: client L3 渲染 + locale**（防御：ok 非布尔显示 '—'）
- [ ] **Step 2: `node --check` + locale 集合一致 + Commit** `feat(memory-hub): 面板 L3 状态渲染`

---

### Task 6: M3 live 校准 + 验收（controller 主导，含真机演练）

**Files:**
- Modify: `packages/memory-hub/README.md`（验收记录表补 M3 实测行）

- [ ] **Step 1: 重启 DSH 加载全部改动（controller 请用户重启）**
- [ ] **Step 2: tdai conversation/search 命中语义校准**：真实对话一轮后 180s 看 tdai L3 是否命中；未命中则读 proxy 响应原文（docker logs tdai-proxy + 直接 curl 带 401 备注核对匹配方式），按实测调整 fingerprint 匹配实现（此为唯一允许的实现微调点，改后补测试）
- [ ] **Step 3: cognee L3 校验**：真实一轮 → 120s 后 cognee L3 confirmed
- [ ] **Step 4: M2 端到端**（征得用户同意后）：docker stop cognee → 用户聊 1-2 轮（捕获入队）→ docker start cognee → 队列自动补写 → cognee_search 检索到那几轮内容 + 面板队列深度归零
- [ ] **Step 5: README 验收表补录 + Commit** `docs(memory-hub): M3 验收记录`

---

### Task 7: 收尾

- [ ] **Step 1: 全量 `npm test`；终审（whole-branch，最 capable 模型）；PR #1 标题/描述更新为 M1+M1.1+M2+M3 全量**
- [ ] **Step 2: 按终审结论执行（findings → 单个修复波次；干净 → 请用户选合并方式）**

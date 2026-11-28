# 记忆与内核 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有 `@wfm-cn/dsh-storage` 插件上实现记忆收集、记忆读取、驳回归因、疑问与通知、人格/规则、内置定时任务、内核、自主权限、设置同步，以及向量模型（插件内配置）。

**Architecture:** 在现有 Prisma 多数据库后端之上，增加适配器式的 `DbAdapter` 接口（业务层不写死 SQL），按领域拆分模块：设置、记忆、疑问、通知、人格、任务、内核、权限、模型。插件通过 DSH 的 `settings` 服务注册设置区，通过 `llm` 服务调用模型。所有凭据加密保存，密钥在系统钥匙串。

**Tech Stack:** TypeScript（ESM）、Prisma 7（mysql / postgresql / sqlite / sqlserver 适配器）、Vitest、esbuild（客户端 IIFE）、React（宿主提供）、ECharts（图谱）、系统钥匙串（加密密钥）。

**Spec:** `docs/superpowers/specs/2026-11-19-memory-kernel-design.md`

## Global Constraints

- 不修改 DSH 源码；所有扩展通过插件的 `dsh` 清单与宿主服务完成。
- 数据库访问只能经由适配器接口，业务代码中不得出现 SQL 字符串或方言。
- 敏感信息（数据库密码、SMTP 授权码、向量模型 API Key）在写入本地与数据库前加密，明文不落盘、不同步。
- 配置以 JSON 形式存于后台，不向用户展示原始 JSON。
- 疑问不替用户作答；超时只提醒，不默认处理。
- 本地为设置权威；冲突按最后修改时间取较新者；写入覆盖旧值。
- 记忆读取占用的 token 上限为模型上下文长度的 20%。
- 不补跑错过的定时任务。
- 集成测试使用真实 MySQL；单元测试可使用 SQLite 内存库。

## Review Focus

1. **数据库离线时修改设置**：修改必须落本地并立即生效，恢复后再推送，不得丢失。对应 Task 4 与 Task 5 的测试。
2. **同一设置两端都改**：按 `updated_at` 取较新者，较旧者不得覆盖较新者。对应 Task 4 的测试。
3. **记忆收集失败**：游标不得前移，必须通知用户，并能从概览重试。对应 Task 9 与 Task 13 的测试。
4. **会话记忆单次加载**：同一会话只加载一次；用户未授权时不得回忆历史。对应 Task 11 的测试。
5. **密钥丢失**：钥匙串中的密钥不存在时，敏感功能停用并提示，不得以明文回退。对应 Task 3 的测试。
6. **权限绕过**：模型或提示词不得绕过闸门执行敏感动作；待定与每次询问档位必须挂起。对应 Task 19a 的测试。

---

## File Structure

新增（按职责划分）：

- `src/db/adapter.ts` — `DbAdapter` 与各 Repository 接口定义（无实现）。
- `src/db/prisma-adapter.ts` — 基于 Prisma 的通用适配器实现，按 provider 选择驱动。
- `src/db/memory-repo.ts`、`src/db/question-repo.ts`、`src/db/settings-repo.ts`、`src/db/task-repo.ts`、`src/db/persona-repo.ts`、`src/db/permission-repo.ts`、`src/db/notification-repo.ts`、`src/db/sync-repo.ts` — 各仓储的 Prisma 实现。
- `src/secrets/keychain.ts` — 系统钥匙串读写密钥。
- `src/secrets/crypto.ts` — AES-GCM 加解密（纯函数）。
- `src/settings/store.ts` — 本地设置存储与冲突合并。
- `src/settings/sync.ts` — 本地与数据库的定时同步。
- `src/memory/collector.ts` — 轮次触发、判断、游标。
- `src/memory/archive.ts` — 归档补收集与"无价值"记录。
- `src/memory/reader.ts` — 三层读取与 token 预算。
- `src/memory/session-load.ts` — 新会话单次加载与主动回忆权限。
- `src/memory/rejection.ts` — 驳回归因。
- `src/memory/summary.ts` — 会话摘要。
- `src/questions/service.ts` — 疑问创建、回答、多轮追问、回填。
- `src/notify/channel.ts` — `NotifyChannel` 接口。
- `src/notify/email.ts` — SMTP 邮件渠道。
- `src/notify/reminder.ts` — 疑问提醒调度（首次延迟、重复间隔、次数上限）。
- `src/persona/store.ts` — 人格/灵魂/规则的版本化与单条回滚。
- `src/scheduler/tasks.ts` — 内置定时任务（间隔与固定时刻）。
- `src/scheduler/failures.ts` — 失败记录与重试。
- `src/kernel/kernel.ts` — 内核三问。
- `src/permissions/store.ts` — 三档权限与四种回答。
- `src/permissions/gate.ts` — 工具执行层强制闸门。
- `src/models/config.ts` — 对话模型、上下文长度、收集/内核/向量模型选择。
- `src/models/embedding.ts` — 向量模型调用（厂家适配）。
- `src/models/token-budget.ts` — 上下文长度与 20% 预算计算。
- `src/settings-panel.ts` — 向 DSH `settings` 服务注册插件设置区。
- `src/client/...` — 客户端界面（沿用现有 `src/client/` 结构）。

修改：

- `src/backends/database.ts` — 改为实现 `DbAdapter`，保留现有镜像逻辑。
- `src/index.ts` — 组装各模块、注册服务与工具。
- `src/config.ts` — 增加新设置项的 Schema。
- `src/types.ts` — 增加领域类型。

测试位于 `src/**/*.test.ts`，集成测试位于 `test/integration/`。

---

## Phase 1：数据库适配器与设置

### Task 1: 定义 DbAdapter 接口

**Files:**
- Create: `src/db/adapter.ts`
- Test: `src/db/adapter.test.ts`

**Interfaces:**
- Produces: `DbAdapter`（`connect`、`close`、`ping`、`migrate`，以及各 Repository 只读属性）；`MemoryRepository`、`SettingsRepository`、`QuestionRepository`、`SyncRecordRepository`、`PersonaRepository`、`PermissionRepository`、`TaskRepository`、`NotificationRepository` 的方法签名。

- [ ] **Step 1: 写失败测试** — 断言 `DbAdapter` 的每个 Repository 属性存在，并且接口可以被一个假实现满足（类型级测试，用 `expectTypeOf`）。
- [ ] **Step 2: 运行测试确认失败** — `pnpm vitest run src/db/adapter.test.ts`，期望：模块不存在。
- [ ] **Step 3: 实现 `src/db/adapter.ts`** — 只包含接口与类型，不含实现。
- [ ] **Step 4: 运行测试确认通过** — 期望：PASS。
- [ ] **Step 5: 提交** — `git commit -m "feat(db): define DbAdapter interfaces"`

### Task 2: Prisma 通用适配器

**Files:**
- Create: `src/db/prisma-adapter.ts`
- Modify: `src/backends/database.ts`
- Test: `src/db/prisma-adapter.test.ts`（SQLite 内存库）

**Interfaces:**
- Consumes: `DbAdapter`（Task 1）
- Produces: `createPrismaAdapter(config: DatabaseBackendConfig): DbAdapter`

- [ ] **Step 1: 写失败测试** — 用 SQLite 内存库调用 `connect`、`migrate`、`ping`，断言 `ping()` 返回 `true`，且 `close()` 后 `ping()` 返回 `false`。
- [ ] **Step 2: 运行测试确认失败**。
- [ ] **Step 3: 实现适配器** — 复用 `src/backends/database.ts` 已有的 provider 选择与 Prisma 客户端生成逻辑，把它包装为 `DbAdapter`。现有镜像写入路径保持不变。
- [ ] **Step 4: 运行测试确认通过**，并运行全部现有测试确认无回归：`pnpm test`。
- [ ] **Step 5: 提交** — `git commit -m "feat(db): prisma-backed DbAdapter"`

### Task 3: 凭据加密与钥匙串

**Files:**
- Create: `src/secrets/crypto.ts`、`src/secrets/keychain.ts`
- Test: `src/secrets/crypto.test.ts`、`src/secrets/keychain.test.ts`

**Interfaces:**
- Produces: `encrypt(plain: string, key: Buffer): string`、`decrypt(cipher: string, key: Buffer): string`（AES-GCM，输出 `iv:tag:data` 的 base64 组合）；`getOrCreateKey(): Promise<Buffer>`、`loadKey(): Promise<Buffer | undefined>`（钥匙串读写，服务名 `dsh-storage`）。

- [ ] **Step 1: 写失败测试** — `decrypt(encrypt(x, k), k) === x`；用错误的密钥解密抛错；同一明文两次加密结果不同（随机 IV）。
- [ ] **Step 2: 运行测试确认失败**。
- [ ] **Step 3: 实现 `crypto.ts`** — 使用 `node:crypto` 的 `aes-256-gcm`，IV 为 12 字节随机数。
- [ ] **Step 4: 运行测试确认通过**。
- [ ] **Step 5: 写失败测试（钥匙串）** — `loadKey()` 在钥匙串无条目时返回 `undefined`；`getOrCreateKey()` 首次调用创建 32 字节密钥并可再次读出。钥匙串通过可注入的后端（测试用内存实现）。
- [ ] **Step 6: 实现 `keychain.ts`**，使用系统钥匙串命令行接口（macOS `security`），通过注入的后端隔离，便于测试。
- [ ] **Step 7: 验证密钥缺失的行为** — 密钥不存在时，`decrypt` 所在的调用路径必须抛出 `KeyMissingError`，且不回退为明文。写失败测试覆盖。
- [ ] **Step 8: 运行全部测试通过**，提交：`git commit -m "feat(secrets): AES-GCM with keychain-held key"`

### Task 4: 设置存储与本地权威

**Files:**
- Create: `src/settings/store.ts`、`src/settings/merge.ts`
- Test: `src/settings/merge.test.ts`、`src/settings/store.test.ts`

**Interfaces:**
- Consumes: `SettingsRepository`（Task 1）
- Produces: `SettingsDocument = { values: Record<string, unknown>; updatedAt: Record<string, string> }`；`mergeSettings(local: SettingsDocument, remote: SettingsDocument): SettingsDocument`（逐项按 `updatedAt` 取较新者，相同时保留本地）；`SettingsStore` 的 `get(key)`、`set(key, value)`（同时更新 `updatedAt`）。

- [ ] **Step 1: 写失败测试** — 两端修改同一项，较新的一方胜出；只有一端修改时，修改端的值被采用；`set` 后 `updatedAt` 被更新。
- [ ] **Step 2: 运行测试确认失败**。
- [ ] **Step 3: 实现 `merge.ts` 与 `store.ts`**，`store` 本地写入文件后立即生效。
- [ ] **Step 4: 运行测试确认通过**。
- [ ] **Step 5: 提交** — `git commit -m "feat(settings): local-authoritative store with newest-wins merge"`

### Task 5: 设置同步与离线补推

**Files:**
- Create: `src/settings/sync.ts`
- Modify: `src/settings/store.ts`
- Test: `src/settings/sync.test.ts`（使用真实 MySQL 的集成测试放入 `test/integration/settings-sync.test.ts`）

**Interfaces:**
- Consumes: `SettingsStore`（Task 4）、`SettingsRepository`、`SyncRecordRepository`
- Produces: `SettingsSync.run(): Promise<SyncResult>`；`SettingsSync.schedule(intervalMs)`；`SyncResult = { pushed: number; pulled: number; offline: boolean }`

- [ ] **Step 1: 写失败测试（离线）** — 数据库不可达时，`set` 仍然成功并落本地；`run()` 返回 `offline: true`，不抛出异常。
- [ ] **Step 2: 运行测试确认失败**。
- [ ] **Step 3: 实现离线分支** — 捕获连接错误，标记离线，保留待推送的变更集合。
- [ ] **Step 4: 写失败测试（恢复补推）** — 离线期间的修改在恢复后被推送，`sync_records` 写入一条记录。
- [ ] **Step 5: 实现补推与 `sync_records` 写入。**
- [ ] **Step 6: 写集成测试（真实 MySQL）** — 通过 `TEST_MYSQL_URL` 环境变量连接；覆盖两端冲突的 newest-wins。未设置环境变量时跳过。
- [ ] **Step 7: 运行全部测试通过**，提交：`git commit -m "feat(settings): sync to database with offline queue"`

---

## Phase 2：记忆数据与收集

### Task 6: 会话收集状态（按会话独立计数）

**Files:**
- Create: `src/memory/state.ts`
- Test: `src/memory/state.test.ts`

**Interfaces:**
- Consumes: `MemoryRepository`（Task 1）
- Produces: `CollectState = { sessionId: string; memoryEnabled: boolean; turns: number; cursor: string | null; pending: string[]; summaries: string[]; archived: boolean }`；`recordTurn(state): CollectState`（轮数 +1）；`shouldCollect(state, threshold): boolean`（仅当 `memoryEnabled && !archived && turns % threshold === 0`）。

- [ ] **Step 1: 写失败测试** — 会话 A 聊 7 次、会话 B 聊 5 次，阈值 10 时两者都不触发；A 到 10 次只有 A 触发。
- [ ] **Step 2: 运行测试确认失败**。
- [ ] **Step 3: 实现 `state.ts`**，纯函数，不做 I/O。
- [ ] **Step 4: 运行测试确认通过**。
- [ ] **Step 5: 提交** — `git commit -m "feat(memory): per-session turn counting"`

### Task 7: 收集判定与游标（不记忆不跳过）

**Files:**
- Create: `src/memory/collector.ts`
- Test: `src/memory/collector.test.ts`

**Interfaces:**
- Consumes: `CollectState`（Task 6）、收集模型调用 `CollectModel`（接口，Task 17 实现）
- Produces: `collect(state, options): Promise<CollectOutcome>`；`CollectOutcome = { kind: 'remembered' | 'deferred' | 'rejected-unsure' | 'failed'; state: CollectState; memories?: MemoryDraft[]; question?: QuestionDraft; error?: string }`

- [ ] **Step 1: 写失败测试（记忆）** — 模型返回有价值内容时，结果为 `remembered`，游标前移到最新消息，`summaries` 追加一条摘要。
- [ ] **Step 2: 写失败测试（暂缓）** — 模型返回"暂不记忆"时，结果为 `deferred`，游标不变，`pending` 保留这段内容。
- [ ] **Step 3: 写失败测试（驳回待理解）** — 模型表示无法判断时，结果为 `rejected-unsure` 并生成一条 `QuestionDraft`。
- [ ] **Step 4: 写失败测试（失败）** — 模型调用抛错时，结果为 `failed`，游标不变，`error` 有值。
- [ ] **Step 5: 运行测试确认全部失败**。
- [ ] **Step 6: 实现 `collector.ts`**，依据模型返回的结构化 JSON 判定类别（`remember` / `defer` / `unsure`）。
- [ ] **Step 7: 运行测试确认通过**。
- [ ] **Step 8: 提交** — `git commit -m "feat(memory): collection outcomes with cursor semantics"`

### Task 8: 归档补收集与"无价值"记录

**Files:**
- Create: `src/memory/archive.ts`
- Test: `src/memory/archive.test.ts`

**Interfaces:**
- Consumes: `collect`（Task 7）、`CollectState`（Task 6）
- Produces: `archiveSession(state, options): Promise<ArchiveOutcome>`；`ArchiveOutcome = { kind: 'remembered' | 'no-value'; note: string; state: CollectState }`

- [ ] **Step 1: 写失败测试（有价值）** — 归档时存在未收集的 8 轮且判定有价值，结果为 `remembered`，记忆被写入。
- [ ] **Step 2: 写失败测试（无价值）** — 判定无价值时，结果为 `no-value`，`note` 为 `该会话已归档，未收集内容已判定为无价值`，并写入记录，不静默丢弃。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 实现 `archive.ts`**，归档后将 `archived` 置为 `true`，不再触发。
- [ ] **Step 5: 运行测试确认通过**，提交：`git commit -m "feat(memory): archive backfill with explicit no-value record"`

### Task 9: 收集失败通知与重试

**Files:**
- Create: `src/scheduler/failures.ts`
- Test: `src/scheduler/failures.test.ts`

**Interfaces:**
- Consumes: `TaskRepository`（Task 1）、`NotifyChannel`（Task 14）
- Produces: `recordFailure(failure: FailureDraft): Promise<FailureRecord>`；`listFailures(): Promise<FailureRecord[]>`；`retry(id: string, runner: () => Promise<void>): Promise<RetryResult>`；`FailureRecord = { id; kind: 'memory-collect' | 'kernel' | 'scheduled'; ref: string; reason: string; createdAt: string; attempts: number }`

- [ ] **Step 1: 写失败测试** — 记录失败后，`listFailures` 能读到该条；`notify` 被调用一次，内容包含失败原因。
- [ ] **Step 2: 写失败测试（重试）** — `retry` 成功后该条被移除；失败则 `attempts` 加 1，记录保留。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 实现 `failures.ts`**。
- [ ] **Step 5: 运行测试确认通过**，提交：`git commit -m "feat(failures): record, notify and retry failed jobs"`

### Task 10: 记忆读取（三层）与 Token 预算

**Files:**
- Create: `src/models/token-budget.ts`、`src/memory/reader.ts`
- Test: `src/models/token-budget.test.ts`、`src/memory/reader.test.ts`

**Interfaces:**
- Consumes: `MemoryRepository`（Task 1）
- Produces: `budgetFor(contextWindow: number): number`（返回 `Math.floor(contextWindow * 0.2)`）；`readMemories(query, budget): Promise<ReadResult>`；`ReadResult = { types: string[]; summaries: Summary[]; details: Detail[]; tokensUsed: number }`，读取顺序为类型 → 简介 → 细节，超出预算时停止加载细节。

- [ ] **Step 1: 写失败测试（预算）** — `budgetFor(1_000_000) === 200_000`；`budgetFor(200_000) === 40_000`。
- [ ] **Step 2: 写失败测试（三层顺序）** — 读取时先返回类型，再返回简介，细节只对相关条目返回。
- [ ] **Step 3: 写失败测试（预算截断）** — 预算不足时，`tokensUsed <= budget`，细节被截断而简介保留。
- [ ] **Step 4: 运行测试确认失败**。
- [ ] **Step 5: 实现 `token-budget.ts` 与 `reader.ts`**。
- [ ] **Step 6: 运行测试确认通过**，提交：`git commit -m "feat(memory): three-layer reader within 20% context budget"`

### Task 11: 会话记忆单次加载与主动回忆权限

**Files:**
- Create: `src/memory/session-load.ts`
- Test: `src/memory/session-load.test.ts`

**Interfaces:**
- Consumes: `CollectState`（Task 6）、`readMemories`（Task 10）、`PermissionStore`（Task 19）
- Produces: `beforeFirstMessage(state, contextWindow): Promise<LoadResult>`（新会话、开关开启、尚未加载时加载一次，并把 `loaded` 置位）；`recall(state, request, contextWindow): Promise<LoadResult>`（仅当开关开启且用户明确要求回忆时执行）；`LoadResult = { loaded: boolean; reason: string; read?: ReadResult }`

- [ ] **Step 1: 写失败测试（单次）** — 同一会话连续两次调用 `beforeFirstMessage`，第二次返回 `loaded: false`，原因为 `already-loaded`。
- [ ] **Step 2: 写失败测试（开关关闭）** — 开关关闭时 `beforeFirstMessage` 与 `recall` 都返回 `loaded: false`，原因为 `memory-disabled`。
- [ ] **Step 3: 写失败测试（回忆权限）** — 未授予回忆权限时，`recall` 返回 `loaded: false`，原因为 `permission-required`。
- [ ] **Step 4: 运行测试确认失败**。
- [ ] **Step 5: 实现 `session-load.ts`**。
- [ ] **Step 6: 运行测试确认通过**，提交：`git commit -m "feat(memory): load once per new session; recall requires permission"`

### Task 12: 驳回归因

**Files:**
- Create: `src/memory/rejection.ts`
- Test: `src/memory/rejection.test.ts`

**Interfaces:**
- Consumes: `RejectionRepository`（Task 1）、`QuestionService`（Task 13）、分类模型调用（Task 17）
- Produces: `handleRejection(input: RejectionInput): Promise<RejectionOutcome>`；`RejectionOutcome = { kind: 'applied' | 'asked'; category?: 'inaccurate' | 'not-needed' | 'bad-timing' | 'overreach'; ruleChange?: string; questionId?: string }`

- [ ] **Step 1: 写失败测试（明确归因）** — 归因为 `inaccurate` 且置信度足够时，结果为 `applied`，`ruleChange` 有值。
- [ ] **Step 2: 写失败测试（不确定则提问）** — 归因为 `unknown` 时，结果为 `asked`，生成一条 `source = reject_reason` 的疑问。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 实现 `rejection.ts`**，记录每次驳回到 `rejections` 表。
- [ ] **Step 5: 运行测试确认通过**，提交：`git commit -m "feat(rejection): attribute rejections; ask when unsure"`

---

## Phase 3：疑问、通知、人格与任务

### Task 13: 疑问服务与多轮追问

**Files:**
- Create: `src/questions/service.ts`
- Test: `src/questions/service.test.ts`

**Interfaces:**
- Consumes: `QuestionRepository`（Task 1）
- Produces: `create(draft: QuestionDraft): Promise<Question>`；`reply(id: string, message: string): Promise<ReplyOutcome>`（含"再问我细节"时追加追问、疑问保持待回答）；`answer(id: string, answer: string, applyTo: string): Promise<Question>`（回填后置为 `answered`）；`archive(id: string): Promise<Question>`；`ReplyOutcome = { kind: 'followup' | 'answered'; question: Question }`

- [ ] **Step 1: 写失败测试（追问）** — 回复"再问我细节"后，疑问仍为 `pending`，`question_messages` 增加一条追问。
- [ ] **Step 2: 写失败测试（回答）** — 回答后状态为 `answered`，`applyTo` 对应的目标被回填。
- [ ] **Step 3: 写失败测试（不替用户作答）** — 超时不会改变状态，也不会自动生成答案。
- [ ] **Step 4: 运行测试确认失败**。
- [ ] **Step 5: 实现 `service.ts`**。
- [ ] **Step 6: 运行测试确认通过**，提交：`git commit -m "feat(questions): multi-turn follow-up and apply-on-answer"`

### Task 14: 通知渠道与疑问提醒

**Files:**
- Create: `src/notify/channel.ts`、`src/notify/email.ts`、`src/notify/reminder.ts`
- Test: `src/notify/email.test.ts`、`src/notify/reminder.test.ts`

**Interfaces:**
- Consumes: `QuestionRepository`（Task 1）、`NotificationRepository`（Task 1）、凭据（Task 3）
- Produces: `interface NotifyChannel { id: string; send(message: NotifyMessage): Promise<NotifyResult> }`；`EmailChannel`（SMTP，授权码由凭据解密）；`scheduleReminders(policy: ReminderPolicy): void`，`ReminderPolicy = { firstAfterMs: number; repeatEveryMs: number; maxTimes: number }`

- [ ] **Step 1: 写失败测试（渠道接口）** — `EmailChannel` 实现 `NotifyChannel`，`send` 返回 `{ ok: boolean; error?: string }`。
- [ ] **Step 2: 写失败测试（首次延迟）** — 待回答疑问未超过 `firstAfterMs` 时不提醒；超过后提醒一次。
- [ ] **Step 3: 写失败测试（重复间隔与次数上限）** — 之后每隔 `repeatEveryMs` 提醒一次，达到 `maxTimes` 后停止。
- [ ] **Step 4: 写失败测试（不替用户作答）** — 提醒内容只陈述数量，不包含答案。
- [ ] **Step 5: 运行测试确认失败**。
- [ ] **Step 6: 实现三个文件**。`EmailChannel` 通过注入的 SMTP 传输层实现，便于测试。
- [ ] **Step 7: 运行测试确认通过**，提交：`git commit -m "feat(notify): email channel and question reminders"`

### Task 15: 人格 / 灵魂 / 规则（版本化与单条回滚）

**Files:**
- Create: `src/persona/store.ts`
- Test: `src/persona/store.test.ts`

**Interfaces:**
- Consumes: `PersonaRepository`（Task 1）
- Produces: `save(kind: 'persona' | 'soul' | 'rules', items: RuleItem[]): Promise<PersonaVersion>`（生成新版本，保留历史）；`rollbackRule(kind, ruleId, toVersion): Promise<PersonaVersion>`（只回滚该条，其它条目保持最新）；`RuleItem = { id: string; text: string }`

- [ ] **Step 1: 写失败测试（新版本）** — 保存后版本号递增，旧版本仍可读取。
- [ ] **Step 2: 写失败测试（单条回滚）** — 回滚一条规则后，其它规则保持当前版本的内容。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 实现 `store.ts`**。
- [ ] **Step 5: 运行测试确认通过**，提交：`git commit -m "feat(persona): versioned rules with single-rule rollback"`

### Task 16: 内置定时任务（间隔与固定时刻，不补跑）

**Files:**
- Create: `src/scheduler/tasks.ts`
- Test: `src/scheduler/tasks.test.ts`

**Interfaces:**
- Consumes: `TaskRepository`（Task 1）、`recordFailure`（Task 9）
- Produces: `interface TaskSchedule = { kind: 'interval'; everyMs: number } | { kind: 'times'; times: string[] }`（`times` 为 `HH:mm`）；`nextRun(schedule, now): Date`；`ScheduledTask = { id; name; schedule; link: 'memory-collect' | 'kernel' | 'notify' | 'custom'; enabled: boolean }`；`TaskRunner.tick(now): Promise<RunReport>`（只执行已到期的任务，错过的不追溯）

- [ ] **Step 1: 写失败测试（下次执行时间）** — `times: ['09:00','18:00']`，当前为 10:00 时，下次为 18:00；间隔任务按 `everyMs` 推算。
- [ ] **Step 2: 写失败测试（不补跑）** — 应用停止期间错过的执行，恢复后只在下次到期时执行一次，不补跑历史次数。
- [ ] **Step 3: 写失败测试（失败转入失败记录）** — 任务执行抛错时调用 `recordFailure`，并通知用户。
- [ ] **Step 4: 运行测试确认失败**。
- [ ] **Step 5: 实现 `tasks.ts`**。
- [ ] **Step 6: 运行测试确认通过**，提交：`git commit -m "feat(scheduler): built-in tasks, no catch-up, failures recorded"`

---

## Phase 4：内核、权限与模型

### Task 17: 模型配置与调用（统一在概览/模型页选择）

**Files:**
- Create: `src/models/config.ts`
- Test: `src/models/config.test.ts`

**Interfaces:**
- Consumes: DSH `llm` 服务（`listModels`、`resolveModelInfo`、`prepareCall`、`stream`）
- Produces: `ModelSelection = { chat: string; chatContextWindow: number; collect: string; kernel: string; embedding: string | null }`；`loadSelection(): ModelSelection`；`saveSelection(next: ModelSelection): Promise<void>`（经 `settings` 写入，遵循本地权威）；`callModel(role: 'collect' | 'kernel' | 'classify', prompt, schema): Promise<unknown>`（按角色选择模型，返回结构化 JSON）

- [ ] **Step 1: 写失败测试（角色选择）** — `callModel('collect', ...)` 使用 `collect` 配置的模型，而非 `chat` 模型。
- [ ] **Step 2: 写失败测试（结构化输出校验）** — 模型返回不符合 `schema` 的内容时，抛出 `ModelOutputError`，不推进游标。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 实现 `config.ts`**，模型列表来自 `llm.listModels`，测试用注入的假 `llm`。
- [ ] **Step 5: 运行测试确认通过**，提交：`git commit -m "feat(models): per-role model selection and structured calls"`

### Task 18: 向量模型（插件内配置，厂家适配）

**Files:**
- Create: `src/models/embedding.ts`
- Test: `src/models/embedding.test.ts`

**Interfaces:**
- Consumes: 凭据（Task 3）、`ModelSelection.embedding`（Task 17）
- Produces: `interface EmbeddingProvider { id: 'dashscope' | 'zhipu' | 'volcengine' | 'minimax' | 'bge-local'; dimension: number; embed(texts: string[], signal?: AbortSignal): Promise<number[][]> }`；`createEmbeddingProvider(id, apiKey): EmbeddingProvider`；`EMBEDDING_CATALOG: { id; label; defaultModel; dimension }[]`

- [ ] **Step 1: 写失败测试（目录）** — `EMBEDDING_CATALOG` 包含阿里通义、智谱、火山引擎、MiniMax、智源 BGE 五项，每项 `dimension` 为正整数。
- [ ] **Step 2: 写失败测试（请求格式）** — 每个厂家适配器向其端点发送符合其格式的请求；用注入的 `fetch` 假实现断言请求体。
- [ ] **Step 3: 写失败测试（维度一致性）** — 返回向量的长度与 `dimension` 不一致时，抛出 `EmbeddingDimensionError`。
- [ ] **Step 4: 运行测试确认失败**。
- [ ] **Step 5: 实现 `embedding.ts`**，各厂家端点与模型名以官方文档为准（阿里 DashScope 兼容模式、智谱 BigModel、火山方舟、MiniMax、本地 BGE）。
- [ ] **Step 6: 运行测试确认通过**，提交：`git commit -m "feat(models): embedding providers with dimension checks"`

### Task 19: 权限档位存储（三档 + 四选项）

**Files:**
- Create: `src/permissions/store.ts`
- Test: `src/permissions/store.test.ts`

**Interfaces:**
- Consumes: `PermissionRepository`（Task 1）
- Produces: `type Tier = 'auto' | 'ask-every-time' | 'pending'`；`type Answer = 'allow-once' | 'allow-always' | 'deny' | 'ask-always'`；`tierOf(action: string): Promise<Tier>`（未记录时返回 `pending`）；`applyAnswer(action: string, answer: Answer, source: string): Promise<Tier>`（`allow-always` → `auto`，`ask-always` → `ask-every-time`，`allow-once` 与 `deny` 不改档位）；`revoke(action: string): Promise<Tier>`（`auto` 或 `ask-every-time` 撤销后回到 `pending`，立即生效）

- [ ] **Step 1: 写失败测试（默认待定）** — 未记录的动作 `tierOf` 返回 `pending`。
- [ ] **Step 2: 写失败测试（以后都允许）** — `applyAnswer(a, 'allow-always')` 后 `tierOf` 返回 `auto`。
- [ ] **Step 3: 写失败测试（以后都问我）** — `applyAnswer(a, 'ask-always')` 后 `tierOf` 返回 `ask-every-time`，且之后即使用户曾允许过，也不会自动升级为 `auto`。
- [ ] **Step 4: 写失败测试（仅这一次不改档位）** — `allow-once` 与 `deny` 之后，`tierOf` 仍为调用前的档位。
- [ ] **Step 5: 写失败测试（撤销回待定）** — `revoke` 对 `auto` 与 `ask-every-time` 都返回 `pending`，紧接着的 `tierOf` 立即为 `pending`。
- [ ] **Step 6: 运行测试确认失败**。
- [ ] **Step 7: 实现 `store.ts`**，每次变更写入 `permissions` 表（动作、档位、来源、变更时间）。
- [ ] **Step 8: 运行测试确认通过**，提交：`git commit -m "feat(permissions): three tiers and four answers"`

### Task 19a: 权限强制闸门（工具执行层）

**Files:**
- Create: `src/permissions/gate.ts`
- Test: `src/permissions/gate.test.ts`

**Interfaces:**
- Consumes: `tierOf`、`applyAnswer`（Task 19）、`QuestionService.create`（Task 13）、DSH `approval` 服务
- Produces: `gate(action: string, run: () => Promise<T>): Promise<GateResult<T>>`；`GateResult<T> = { kind: 'executed'; value: T } | { kind: 'waiting'; questionId: string } | { kind: 'denied' }`

- [ ] **Step 1: 写失败测试（自主直接执行）** — 档位为 `auto` 时，`run` 被调用一次，结果为 `executed`。
- [ ] **Step 2: 写失败测试（待定与每次询问不执行）** — 档位为 `pending` 或 `ask-every-time` 时，`run` 不被调用，结果为 `waiting`，并创建一条疑问。
- [ ] **Step 3: 写失败测试（拒绝）** — 用户回答 `deny` 后，结果为 `denied`，`run` 不被调用。
- [ ] **Step 4: 写失败测试（仅这一次）** — 回答 `allow-once` 后，本次 `run` 执行一次，档位不变，下一次同类动作仍询问。
- [ ] **Step 5: 写失败测试（提示词不作为依据）** — 闸门的判断只读取 `tierOf`，不读取模型输出或提示词内容。
- [ ] **Step 6: 运行测试确认失败**。
- [ ] **Step 7: 实现 `gate.ts`**，在 `run` 之前查询档位，未授权则不执行。
- [ ] **Step 8: 运行测试确认通过**，提交：`git commit -m "feat(permissions): enforce tiers in the tool execution gate"`

### Task 20: 内核（三问）

**Files:**
- Create: `src/kernel/kernel.ts`
- Test: `src/kernel/kernel.test.ts`

**Interfaces:**
- Consumes: `callModel('kernel')`（Task 17）、`PersonaStore`（Task 15）、`MemoryRepository`（Task 1）、`QuestionService`（Task 13）、`PermissionStore`（Task 19）
- Produces: `think(now: Date): Promise<KernelRun>`；`KernelRun = { who: Finding; where: Finding; next: Finding; questionIds: string[]; actions: string[] }`，`Finding = { summary: string; proposals: Proposal[] }`，`Proposal = { target: 'persona' | 'soul' | 'rules' | 'task'; text: string; needsConfirm: boolean }`

- [ ] **Step 1: 写失败测试（三问）** — `think` 返回 `who`、`where`、`next` 三个结论，并写入 `kernel_runs`。
- [ ] **Step 2: 写失败测试（人格修改需确认）** — 内核对人格提出修改时，`needsConfirm` 为 `true`，并创建一条疑问，不直接修改。
- [ ] **Step 3: 写失败测试（自主动作）** — 权限为 `auto` 的动作直接执行；`ask` 的动作只创建疑问。
- [ ] **Step 4: 写失败测试（失败）** — 模型调用失败时，调用 `recordFailure`，不写入不完整的 `kernel_runs`。
- [ ] **Step 5: 运行测试确认失败**。
- [ ] **Step 6: 实现 `kernel.ts`**。
- [ ] **Step 7: 运行测试确认通过**，提交：`git commit -m "feat(kernel): who/where/next with confirm-gated changes"`

---

## Phase 5：设置区与概览界面

### Task 21: 注册插件设置区（settings 服务）

**Files:**
- Create: `src/settings-panel.ts`
- Modify: `src/index.ts`
- Test: `src/settings-panel.test.ts`

**Interfaces:**
- Consumes: DSH `settings` 服务（`configure`、`describe`、`update`）、`ModelSelection`（Task 17）、`EMBEDDING_CATALOG`（Task 18）
- Produces: `registerSettingsSection(ctx): () => void`；设置区包含两部分：向量模型（选择厂家、录入 API Key 经凭据加密保存）与模型统一选择的入口。

- [ ] **Step 1: 写失败测试（设置描述）** — `describe()` 返回的插件设置包含"向量模型"项，且其选项与 `EMBEDDING_CATALOG` 一致。
- [ ] **Step 2: 写失败测试（API Key 不明文）** — 保存 API Key 后，设置值中不存在明文，只有凭据引用。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 实现 `settings-panel.ts`**，经 `ctx.get('settings')` 注册。
- [ ] **Step 5: 运行测试确认通过**，提交：`git commit -m "feat(settings-panel): plugin-owned vector model section"`

### Task 22: 概览与失败任务界面

**Files:**
- Create: `src/client/overview.tsx`、`src/client/failures.tsx`
- Modify: `src/client/index.ts`
- Test: `src/client/overview.test.tsx`

**Interfaces:**
- Consumes: `listFailures`（Task 9）、`retry`（Task 9）、模型选择（Task 17）
- Produces: 概览页组件：运行状态、失败任务列表（每项带"重试"按钮）、模型统一配置入口。

- [ ] **Step 1: 写失败测试（失败列表）** — 渲染失败列表，每项有"重试"按钮。
- [ ] **Step 2: 写失败测试（重试）** — 点击重试调用 `retry`，成功后该项从列表移除。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 实现组件**，图标使用线性 SVG，不使用 emoji，备注用 ⓘ tooltip。
- [ ] **Step 5: 运行测试确认通过**，提交：`git commit -m "feat(client): overview with failed-task retry"`

### Task 23: 其余界面（会话、记忆、疑问、人格、任务、内核、权限、通知、模型、数据库）

**Files:**
- Create: `src/client/sessions.tsx`、`src/client/memory.tsx`、`src/client/questions.tsx`、`src/client/persona.tsx`、`src/client/tasks.tsx`、`src/client/kernel.tsx`、`src/client/permissions.tsx`、`src/client/notify.tsx`、`src/client/models.tsx`、`src/client/database.tsx`
- Test: 每个文件对应 `*.test.tsx`

**Interfaces:**
- Consumes: 对应的领域服务（Task 6 至 Task 20）。
- Produces: 与原型 v12 一致的页面结构。界面规则：列表类主操作在卡片标题右侧；下拉框使用自定义组件；不显示原始 JSON；数据库页不展示 JSON 块。

- [ ] **Step 1: 每个页面写一个渲染测试** — 断言页面包含主操作、列表或表单，且不出现 emoji 字符。
- [ ] **Step 2: 运行测试确认失败**。
- [ ] **Step 3: 逐页实现**，每页完成后运行其测试。
- [ ] **Step 4: 运行全部客户端测试**：`pnpm vitest run src/client`。
- [ ] **Step 5: 提交** — 每页一次提交，`git commit -m "feat(client): <page> panel"`

---

## Phase 6：集成与发布

### Task 24: 组装与端到端验证

**Files:**
- Modify: `src/index.ts`
- Test: `test/integration/e2e.test.ts`

**Interfaces:**
- Consumes: 全部模块
- Produces: 插件入口组装所有服务，注册内置任务、内核定时器与设置区。

- [ ] **Step 1: 写集成测试（真实 MySQL）** — 通过 `TEST_MYSQL_URL` 连接；走完整路径：开启会话开关 → 新会话首条消息加载一次记忆 → 到达收集轮数 → 收集成功 → 疑问生成 → 回答 → 回填。
- [ ] **Step 2: 写集成测试（失败路径）** — 模型失败 → 失败记录生成 → 概览重试成功 → 记录移除。
- [ ] **Step 3: 运行测试确认失败**。
- [ ] **Step 4: 组装 `src/index.ts`**，注册服务与定时器。
- [ ] **Step 5: 运行全部测试通过**：`pnpm test` 与 `TEST_MYSQL_URL=... pnpm vitest run test/integration`。
- [ ] **Step 6: 类型检查**：`pnpm typecheck`，期望无错误。
- [ ] **Step 7: 构建**：`pnpm build`，期望成功，`lib/` 产物生成。
- [ ] **Step 8: 提交** — `git commit -m "feat: assemble memory-kernel plugin with e2e coverage"`

### Task 25: 版本与变更记录

**Files:**
- Modify: `package.json`（版本号）、`CHANGELOG.md`、`README.md`

**Interfaces:**
- Consumes: 全部已完成功能
- Produces: 新版本说明，列出功能、已知限制（图谱阈值待调参、DSH 模型页挂载为可选增强）。

- [ ] **Step 1: 更新版本号与 CHANGELOG**，记录各阶段功能。
- [ ] **Step 2: 更新 README**，说明安装、向量模型配置（插件设置区）与凭据加密。
- [ ] **Step 3: 运行全部检查**：`pnpm test && pnpm typecheck && pnpm build`。
- [ ] **Step 4: 提交** — `git commit -m "chore: release notes for memory-kernel"`

---

## 执行方式

本计划使用 **subagent-driven-development**：每个任务由一个全新的子 agent 实现，实现后由独立的审查 agent 检查，通过后再进入下一个任务。阶段之间顺序执行，阶段内无依赖的任务可并行。

Plan complete and saved to `docs/superpowers/plans/2026-11-19-memory-kernel.md`. Please review the plan. Does it capture what you want?

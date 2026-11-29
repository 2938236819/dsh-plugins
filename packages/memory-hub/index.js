/**
 * @wfm-cn/dsh-memory-hub —— 宿主半部（M1 骨架）。
 *
 * 最终形态（M1 观测版，见 docs/superpowers/specs/2026-11-29-memory-hub-design.md）：
 *   1. 适配器注册表 —— cognee / tdai 各一个只读探针（L1 轻探 / L2 中探）；
 *   2. 状态机 —— 由 L1+L2 判定 healthy / degraded / down，只在状态迁移时发 toast；
 *   3. 定时调度器 —— 按 providers.*.tier 跑心跳（默认 standard：轻 10 分钟、中 30 分钟）；
 *   4. webServer 路由 —— `/memory-hub/status` 等给面板轮询；
 *   5. `memory_health_report` 工具 —— 把当前分层健康状态交给模型。
 *
 * 本任务（Task 1）只留骨架：先把包骨架与最小面板装进 DSH，验证侧栏 / 主面板注册链路，
 * 因此 apply 里刻意不做任何注册、不起定时器、不发网络请求（零副作用）。
 */

export const name = 'memory-hub'

export function apply(ctx, config = {}) {
  // Task 5 在此接线：适配器注册表 + 状态机 + 调度器 + webServer 路由 + memory_health_report。
  // 现在留空，避免在注册链路验证前引入任何副作用。
}

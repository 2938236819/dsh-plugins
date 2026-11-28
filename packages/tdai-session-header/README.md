# dsh-tdai-session-header

给 tdai Memory Proxy 补上 DSH 会话身份。

## 问题

DSH 的自定义 `openai-completions` provider 不带 `x-deepseek-harness-session-id`。
tdai Memory Proxy 拿不到会话 id 时：

- 不弹「是否关联团队资产」表单（`config.sessionInit.enabled && conversationId` 为假）；
- skill / knowledge / tdai-memory 三个注入器全部跳过（`injectedSkipped = !conversationId`）。

## 做法

挂 `llm-pi-ai/request-headers` waterfall，把 `request.sessionId`（= `dsh-agent-loop` 的
`session.id`）写进请求头。每个会话 id 不同，所以每个新会话在代理侧都是独立身份。

## 配置

```yaml
- id: tdai-session-header
  name: '@wfm-cn/dsh-tdai-session-header'
  config:
    headerName: x-deepseek-harness-session-id   # 可选
    providers: [tdai]                           # 只对这些 provider 生效
```

## 验证

发一句话后看代理日志：

```bash
docker logs --since 5m tdai-proxy | grep -E 'identity|session-init'
```

应看到 `custom=[x-deepseek-harness-session-id,…]`，且 `[session-init:cb] … → pending_asset_confirm`
（新会话会弹表单）。

# dsh-plugins

[DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) 插件合集。原先分散在多个仓库，现已合并为 monorepo，统一版本管理与发布。

## 插件

| 包 | 说明 | npm |
|---|---|---|
| [`@wfm-cn/dsh-mcp-connectors`](packages/mcp-connectors) | MCP 连接器管理器：HTTP / stdio / 企业微信连接器，微信 ClawBot 扫码登录并接入已绑定的 DSH 会话 | ✅ `0.7.0` |
| [`@wfm-cn/dsh-storage`](packages/storage) | 会话记录持久化 + 多设备共享记忆库：把 session 事件流投影到 MySQL / PostgreSQL / SQLite / SQL Server，不替换 dsh 本地持久化 | ✅ `0.3.3` |
| [`@wfm-cn/dsh-mem0-memory`](packages/mem0-memory) | Mem0 长期记忆接入：自动回忆、自动沉淀，并提供 `search_memory` / `add_memory` 工具 | — |
| [`@wfm-cn/dsh-cognee-memory`](packages/cognee-memory) | 把本地 Cognee 接进 DSH：自动召回 + 自动捕获 + `cognee_search` / `cognee_remember` / `cognee_cognify` | — |
| [`@wfm-cn/dsh-tdai-session-header`](packages/tdai-session-header) | 把 DSH 会话 id 注入 tdai Memory Proxy 请求头，使代理能按会话弹团队选择表单并注入团队资产 | — |

## 结构

```
packages/
  mcp-connectors/        @wfm-cn/dsh-mcp-connectors
  storage/               @wfm-cn/dsh-storage
  cognee-memory/         @wfm-cn/dsh-cognee-memory
  mem0-memory/           @wfm-cn/dsh-mem0-memory
  tdai-session-header/   @wfm-cn/dsh-tdai-session-header
```

每个子目录都是一个独立的 dsh bundle：`package.json` 里的 `dsh.bundle.patch` 指向它自己的 `cordis.patch.yml`，包名与合并前保持一致，所以 profile 里的依赖和 npm 上的发布都不受影响。

## 安装

从 npm：

```bash
dsh plugin add @wfm-cn/dsh-mcp-connectors
```

本地开发用 `link:` 依赖：

```json
{ "dependencies": { "@wfm-cn/dsh-tdai-session-header": "link:/path/to/dsh-plugins/packages/tdai-session-header" } }
```

## 开发

```bash
pnpm install                     # 安装所有子包的依赖
pnpm -r list --depth -1          # 列出子包
pnpm --filter @wfm-cn/dsh-storage pack   # 打包单个子包
```

发布按包进行，版本号各自独立：

```bash
pnpm --filter @wfm-cn/dsh-mcp-connectors publish
```

## 历史

`packages/mcp-connectors`、`packages/storage`、`packages/mem0-memory` 的提交历史通过 `git subtree` 从原仓库导入，`git log` 仍可追溯各自的演进；原仓库已归档，仅作只读快照。

## License

MIT

# @wfm-cn/dsh-mem0-memory

DeepSeek Harness 的 Mem0 长期记忆 bundle，包装官方 [`@mem0/deepseek-plugin`](https://docs.mem0.ai/integrations/deepseek-plugin)。

## 功能

| 能力 | 说明 |
| --- | --- |
| 自动回忆 | 每次模型请求前，用最新用户提问检索 Mem0，把未见过的结果注入上下文 |
| 自动沉淀 | 每轮完成的对话（用户+助手消息）自动存入 Mem0 |
| `search_memory` | 按查询检索相关记忆的工具 |
| `add_memory` | 显式存储事实的工具 |

## 安装

1. 获取 Mem0 API Key（[app.mem0.ai](https://app.mem0.ai)，`m0-` 开头），配置到环境变量 `MEM0_API_KEY`
2. 在 DeepSeek Harness 中：**设置 → 插件 → 添加插件**，选择本仓库 clone 出的目录
3. 按需修改 `cordis.patch.yml` 里的 `userId`

## 升级 @mem0/deepseek-plugin

```bash
# 1. 改 package.json 中 @mem0/deepseek-plugin 的版本
# 2. 在 profile 根目录补装依赖（link 包的传递依赖 pnpm 不会自动装）
cd ~/.dsh/profiles/desktop
pnpm add @mem0/deepseek-plugin@<新版本>
# 3. 设置 → 插件 里重载
```

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `userId` | 必填 | Mem0 用户标识 |
| `apiKey` | `MEM0_API_KEY` 环境变量 | Mem0 平台 Key |
| `autoRecall` | `true` | 请求前自动检索注入 |
| `autoCapture` | `true` | 轮次结束自动存储 |
| `host` | 官方云 | 自建/专属 Mem0 地址 |

# @wfm-cn/dsh-cognee-memory

把本地 [Cognee](https://github.com/topoteretes/cognee) 知识库接进 DSH 的插件。

## 它做什么

| 能力 | 钩子 | 默认 |
|---|---|---|
| **自动召回**：每轮对话前检索 Cognee，把命中片段注入上下文 | `system-prompt/assemble` | 开 |
| **自动捕获**：每轮结束后把对话写回 Cognee 数据集 | `session/event` | 开 |
| `cognee_search` 工具：显式检索 | — | 始终可用 |
| `cognee_remember` 工具：写入一条事实/笔记 | — | 始终可用 |
| `cognee_cognify` 工具：对该数据集建图（走 LLM，慢） | — | 始终可用 |

**不是 MCP**：MCP 是模型主动调用的工具，不会自动注入。要做「自动」，必须挂宿主事件钩子——这就是本插件与 MCP 方案的区别。

## 设置页（v0.2.0 新增）

DSH **设置 → 左侧「Cognee 记忆」** 里可以直接改配置：开关（自动召回 / 自动捕获 / 自动建图）、
服务地址、数据集名、检索方式、召回条数、注入字数上限、召回超时、建图冷却。

- 客户端半部走 `settings.section` 插槽（`client.js`，`__ModuleLoader__` 懒 CJS，**无需构建**）
- 读写走宿主路由：`GET /cognee-memory/config`、`POST /cognee-memory/config`
- 保存后写入 `~/.dsh/cognee-memory.json`，**即时生效，不需要重启 DSH**（宿主钩子每次读最新 settings）
- 优先级：设置页写入 > bundle 里的 `cordis.patch.yml`

## 配置

```yaml
- insert:
    - id: cognee-memory
      name: '@wfm-cn/dsh-cognee-memory'
      config:
        baseUrl: http://localhost:8000
        datasetName: dsh
        autoRecall: true      # 关成 false 就只保留工具
        autoCapture: true     # 关成 false 就不写回
        topK: 3               # 召回几条
        maxChars: 400         # 注入多少字（超出截断）
        timeoutMs: 3000       # 召回超时，超时就不注入、不阻塞对话
        autoCognify: true           # add 之后按冷却自动补 cognify（否则永远搜不到）
        cognifyCooldownMs: 300000   # 冷却 5 分钟，避免每轮都烧 LLM
        searchType: CHUNKS    # CHUNKS 纯向量快；GRAPH_COMPLETION 走 LLM 慢
```

### API Key 放哪

Cognee 用 `X-Api-Key` 鉴权（**不是** Bearer）。按优先级：

1. `config.apiKey`（不推荐，会进 git）
2. 环境变量 `COGNEE_API_KEY`（或 `config.apiKeyEnv` 指定的变量名）
3. 文件 `~/.dsh/cognee-api-key`（推荐，`chmod 600`）

从 Cognee 生成 key：

```bash
# 先在 dashboard 的 API Keys 页创建，或直接调后端
curl -X POST http://localhost:8000/api/v1/auth/api-keys \
  -H "Authorization: Bearer <登录 token>" \
  -H 'Content-Type: application/json' -d '{"name":"dsh"}'
# 把返回的 key 写入文件
printf '%s' '<key>' > ~/.dsh/cognee-api-key && chmod 600 ~/.dsh/cognee-api-key
```

## 两个实测踩到的坑（已在 0.1.1 修复）

1. **`add` 不等于可检索**：Cognee 要求数据集先 `cognify` 建图，否则 search 返回
   `404 NoDataError: its knowledge graph is empty; run cognify`。插件现在把这种 404
   当成「空结果」而不是错误，并在 `add` 之后按冷却时间（默认 5 分钟）后台补一次 cognify。
2. **一轮里助手有多条消息**（工具调用之间的旁白），全存进去会让记忆变成过程噪声。
   现在只保留本轮**最后一条**助手消息，即真正的回答。

> 宿主插件不走 HMR，改完代码必须重启 DSH。

## 设计取舍

- **默认 `CHUNKS`**：纯向量检索，实测约 1.5s，返回干净原文。`GRAPH_COMPLETION` 会再调一次 LLM，慢且返回的是提示词包装（"The question is: ..."），只适合显式检索。
- **召回超时 3s**：超时直接放弃注入。记忆不值得阻塞对话。
- **捕获只做 `add`（切片+向量化）**，不自动 `cognify`：建图要走 LLM，每轮都跑会烧钱。需要建图时显式调 `cognee_cognify`。
- **失败静默**：Cognee 没启动、key 未配置、请求超时，都只打一条 warn，不影响对话。

## 与 tdai 的关系

两者可以并存，但**注入位置会重叠**：

- tdai：对话记忆（我们聊过什么），通过 model provider 注入
- 本插件：知识事实（笔记/文档里的知识点），通过 `system-prompt/assemble` 注入

如果发现上下文里两份内容重复，把 `autoRecall` 关掉（只留工具）是最省的选择。

## 验证

```bash
# 不启动 DSH 也能验证 HTTP 层
node -e "
import('$(pwd)/index.js').then(async (m) => {
  const c = m.createCogneeClient({ baseUrl: 'http://localhost:8000', datasetName: 'dsh' })
  console.log(await c.search('测试'))
})"
```

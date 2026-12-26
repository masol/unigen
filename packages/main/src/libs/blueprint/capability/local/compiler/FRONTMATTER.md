# PAC front matter 规范

PAC 文件由 front matter 与正文组成：

```markdown
---
name: demo
description: 示例 agent
useTemplate: true
tools:
  - type: builtin
    id: builtin::web_search
---

你是示例 agent。
```

- front matter 使用 YAML，所有字段均可省略。
- 正文是系统提示词模板；未设置 `useTemplate: true` 时按静态文本使用。
- 根 agent 与子 agent 均使用同一套 front matter 规范。

## 字段总览

| 字段                  | 类型             | 默认值             | 说明                                             |
| --------------------- | ---------------- | ------------------ | ------------------------------------------------ |
| `name`                | string           | 文件名             | agent 名称                                       |
| `description`         | string           | 自动生成           | agent 描述，用于父 agent 工具目录                |
| `requireModel`        | string           | -                  | 模型选择键，配合 `ctx.settings.userSelModel`     |
| `model`               | string \| object | -                  | 模型选择配置                                     |
| `inputs`              | JSON Schema      | 空对象             | 子 agent 结构化输入；根 agent 忽略               |
| `outputs`             | JSON Schema      | -                  | 子 agent 输出要点描述；根 agent 忽略             |
| `tools`               | array            | 空数组             | 工具声明，见“工具”                               |
| `skills`              | string[]         | 空数组             | 本地技能名称列表，注入 `load_locskill`           |
| `knowledgeBases`      | string[]         | 空数组             | 本地知识库 id 列表，注入 `query_lockc`           |
| `maxSteps`            | number           | `30`               | 单轮最大步数                                     |
| `userTemplate`        | string           | `{{input}}`        | 内联用户提示词模板                               |
| `userTemplatePath`    | string           | -                  | 外部用户模板文件，不能与 `userTemplate` 同时声明 |
| `useTemplate`         | boolean          | `false`            | 是否启用 Handlebars 渲染                         |
| `disableAttachment`   | boolean          | `false`            | 是否禁止把附件注入到 user message                |
| `setDefault`          | object           | `{}`               | `storage` 变量默认值                             |
| `streaming`           | boolean          | `true`             | 根 agent 是否流式输出                            |
| `reasoning`           | enum             | `provider-default` | 推理级别                                         |
| `persist`             | boolean          | `true`             | 是否写入 messages 表                             |
| `history`             | number \| null   | `null`             | 历史策略                                         |
| `timeout`             | number \| object | -                  | 超时配置                                         |
| `temperature`         | number           | -                  | 采样温度                                         |
| `maxOutputTokens`     | number           | -                  | 输出 token 上限                                  |
| `toolCallConcurrency` | number           | -                  | 工具调用并发上限                                 |
| `strict`              | boolean          | -                  | strict tool calling                              |

## 身份与模型

### `name` / `description`

- `name`：agent 名称；省略时使用源文件名。
- `description`：展示给父 agent 的工具描述；省略时自动生成。

### `requireModel` / `model`

- `requireModel`：模型选择键。客户端可以通过 `ctx.settings.userSelModel` 传入映射，例如：

  ```yaml
  requireModel: fast
  ```

  ```ts
  settings.userSelModel = { fast: "openai::gpt-4.1-mini" };
  ```

- `model`：
  - string：作为 `modelPattern` 正则处理；
  - object：作为模型选择选项透传；其中 `modelPattern` 字符串会转成正则。

## 输入与输出

### `inputs`

`inputs` 是 JSON Schema，仅对子 agent 生效。根 agent 的输入是用户原始录入，不声明 `inputs`；若根 agent 声明了该字段，会在编译期告警并忽略。

### `outputs`

`outputs` 是 JSON Schema，仅对子 agent 生效。编译期会将其渲染为“最终回复要点”，追加到子 agent 的系统提示词中，引导自然语言回复覆盖这些要点，而不是强制返回 JSON。根 agent 忽略该字段。

### `x-file` 文件字段

子 agent 可以在 `inputs` 的顶层 `properties` 中使用 `x-file: true` 标记文件路径字段：

```yaml
inputs:
  type: object
  properties:
    image:
      type: string
      x-file: true
      description: 要读取的图片路径
    attachments:
      type: array
      items:
        type: string
      x-file: true
```

支持形态：

- `type: string`：单个文件路径；
- `type: array` + `items.type: string`：多个文件路径；
- 仅识别顶层 `properties` 中的字段；嵌套层级的 `x-file` 暂不生效并会告警。

运行期行为：

- 默认情况下，`x-file` 字段会从 `inputs` 中摘除，路径交给附件转换链路，最终以 user message 的多模态 content 注入；
- `inputs` 中的 `x-file` 字段值如果是字符串，会先按换行符拆分、trim、过滤空行，再作为路径列表处理，以兼容部分 UI 只能提交单个字符串的场景；
- 当 `disableAttachment: true` 时，`x-file` 字段不会被摘除，也不会转成附件，仍作为普通路径字符串保留在 `inputs` / `{{input}}` 中。

## 附件与文件注入

### `disableAttachment`

```yaml
disableAttachment: true
```

默认 `false`，即允许把附件注入到 user message；不设置或设置为 `false` 与既有行为一致。

设置为 `true` 时，本 agent 不会把以下内容转成 user message 的多模态内容：

1. `ctx.files`：用户上传附件，或 `run_agent` 传入的 `files`；
2. `x-file` 字段：子 agent `inputs` 中声明为文件路径的字段。

规则说明：

- 该开关按 agent 自己的 front matter 生效，root agent 与子 agent 都适用；
- 子 agent 不会自动继承父 agent 的 `disableAttachment`，而是读取自己的 front matter；
- 禁用附件注入后，`ctx.files` 附件不会被放入 user message，但 `x-file` 路径字段会保留为普通输入，避免文件路径信息丢失；
- 即使 root agent 设置了 `disableAttachment: true`，其自身不读取附件，也不影响某个子 agent 按自己的 front matter 读取 `x-file` 文件。

## 工具

`tools` 支持四种声明：

### `builtin`

引用全局工具库中的工具：

```yaml
tools:
  - type: builtin
    id: builtin::web_search
    alias: web
```

- `id` 可使用全局 id、唯一 `llmName`、唯一原始工具名，或 MCP 工具引用；
- `alias` 可作为对外调用名，或在多工具展开场景下作为前缀；
- 全局 MCP 工具统一通过 `builtin` 引用，不再使用独立 `type: "mcp"`。

MCP 批量引用可写在 `builtin.id` 中：

```yaml
tools:
  - type: builtin
    id: mcp:brave:*
  - type: builtin
    id: mcpq:brave:search|fetch
  - type: builtin
    id: mcp:*:*
  - type: builtin
    id: mcpq:*:search
```

### `search`

按查询词检索全局工具库：

```yaml
tools:
  - type: search
    query: web search
    limit: 5
```

`limit` 省略时默认 `5`。

### `agent`

引用子 agent：

```yaml
tools:
  - type: agent
    path: ./sub/research
    alias: research
```

- `path` 会按当前 agent 源文件目录解析，省略 `.md` 时会自动补上；
- `alias` 省略时使用子 agent 的 `name`。

### `mcp_local`

声明仅本 agent 使用的局部 MCP 连接：

```yaml
tools:
  - type: mcp_local
    alias: local
    include:
      - search
    transport:
      type: stdio
      command: npx
      args:
        - my-mcp-server
```

- `include` 省略时加载该 MCP 的全部工具；
- 编译期尝试探测元数据，运行期按需连接。

`skills` 与 `knowledgeBases` 也是工具来源：

- `skills`：本地技能名称列表，运行期转换为 `skill:<name>`，命中后注入 `load_locskill` 工具；
- `knowledgeBases`：本地知识库 id 列表，命中后注入 `query_lockc` 工具。

## 用户模板

### `userTemplate` / `userTemplatePath`

- `userTemplate`：内联用户模板；
- `userTemplatePath`：外部用户模板文件路径，按当前 agent 源文件目录解析；
- 两者不能同时声明。

未声明时使用兜底模板 `{{input}}`。

### `useTemplate`

默认 `false`：

- `true`：系统提示词与作者显式声明的用户模板走 Handlebars 渲染；
- `false`：模板按静态文本使用；
- 当 `useTemplate: false` 且用户模板来源是兜底 `{{input}}` 时，运行期直接注入输入值，不会把字面量 `{{input}}` 送入 LLM；
- 作者显式声明的 `userTemplate` / `userTemplatePath` 在 `useTemplate: false` 时原样返回。

模板中可使用内置 helper，例如 `input`、`history`、`fullHistory`、`tool`、`setting`、`storage`、`fileContent`、`skillContent`、`packcode` 等。helper 作为另一个 helper 的参数时应使用 subexpression：

```hbs
{{#each (history)}}
  ...
{{/each}}
```

### `setDefault`

`setDefault` 为 `storage` helper 提供默认值：

```yaml
setDefault:
  theme: dark
  enabled: true
```

模板中可通过 `{{storage "theme"}}` 读取，缺失时回退到 `setDefault`。

## 运行设置

### `maxSteps`

单轮 agent 最大步数，默认 `30`。

### `streaming`

根 agent 是否流式输出，默认 `true`。子 agent 固定走内部流式/回退逻辑，不受该项关闭影响。

### `reasoning`

可选值：

- `provider-default`
- `none`
- `minimal`
- `low`
- `medium`
- `high`
- `xhigh`
- `max`

默认 `provider-default`。

### `persist`

默认 `true`。设置为 `false` 时不写 messages 表，也不写 trace 表；但实时 `ctx.report` 事件仍然发送。

### `history`

历史策略：

| 值             | 语义                                 |
| -------------- | ------------------------------------ |
| `null`（默认） | 根 agent 全部历史；子 agent 等效 `0` |
| `-1`           | 全部历史                             |
| `0`            | 禁用历史                             |
| `N > 0`        | 最多最近 N 条                        |

根 agent 从 `PrjDB.messages` 读取历史；子 agent 使用当前 run 内的内存历史。工具型子 agent 建议显式声明 `history: 0`。

### `timeout`

支持两种形态：

```yaml
timeout: 30000
```

或：

```yaml
timeout:
  totalMs: 60000
  stepMs: 30000
  firstChunkMs: 10000
  chunkMs: 5000
```

未设置时使用 provider 默认行为。

### 其他模型参数

以下字段未设置时使用 provider / SDK 默认行为：

- `temperature`
- `maxOutputTokens`
- `toolCallConcurrency`
- `strict`

## 根 agent 与子 agent 的差异

- 根 agent 不声明 `inputs` / `outputs`，其输入是用户原始录入，输出是直接回复；
- 根 agent 可以从 `PrjDB.messages` 读取会话历史；
- 子 agent 使用结构化 `inputs`，可声明 `outputs` 与 `x-file` 文件字段；
- 子 agent 默认不保留跨调用历史，需要时显式设置 `history`；
- `disableAttachment` 对根 agent 与子 agent 均按各自 front matter 生效。

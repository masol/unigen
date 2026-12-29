---
name: pac-agent-authoring-lite
description: PAC（Prompt-as-Code）agent 定义文件的格式速查精简版。只列"写文件时必须正确"的硬规则：front matter 字段与默认值、正文规则、子 agent 与工具挂载、写前自检。当需要创建、修改、校验 pac agent 定义文件时加载；不含业务提示词写法与多 agent 拓扑设计。
---

# PAC 定义文件速查（维护用）

只回答两件事：**文件长什么样才合法**、**写文件时必须注意什么**。
业务提示词怎么写、要几个 agent 怎么分工——不在本文件范围。

---

## 1 文件形状

```
---
name: xxx
description: 一句话；父 agent 靠这句话决定何时调用本 agent
maxSteps: 20
---
# 正文 —— 就是系统提示词本身
```

- 一个 `.md` = 一个 agent；front matter 必须用 `---` 闭合。
- 正文就是系统提示词本身（源文本）。
- 用户输入 / 父 agent 传入的 inputs **自动作为 user message** 发送。
- 需要动态内容（Skill 正文、文件内容等）时，**用工具获取**（`skills` / `knowledgeBases` / `builtin` 等）。

---

## 2 front matter 字段

| 字段                                                                     | 默认               | 要点                                                                              |
| ------------------------------------------------------------------------ | ------------------ | --------------------------------------------------------------------------------- |
| `name`                                                                   | 文件名去 `.md`     | 展示名；子 agent 未给 `alias` 时也用作调用名                                      |
| `description`                                                            | 自动生成           | **子 agent 必填且要精确**；父 LLM 据此选人                                        |
| `model`                                                                  | —                  | 字符串按正则解释                                                                  |
| `requireModel`                                                           | —                  | 按 key 取用户当前所选模型                                                         |
| `inputs`                                                                 | —                  | JSON Schema(object)→ 父工具参数；**每字段必须写 `description`**；根运行时被忽略   |
| `outputs`                                                                | —                  | JSON Schema(object)→ 追加成"回复要点"；子 agent 返回**自然语言**，不是 JSON       |
| `tools`                                                                  | —                  | 见 §3                                                                             |
| `skills`                                                                 | —                  | 技能 id 列表；编译期校验后自动注入 `load_locskill`，**不要**在 `tools` 里重复声明 |
| `knowledgeBases`                                                         | —                  | 知识库 id 列表；自动注入 `query_lockc`，同样不要重复声明                          |
| `maxSteps`                                                               | `30`               | 工具循环上限                                                                      |
| `history`                                                                | 根=全量；子=**0**  | `-1` 全量 / `0` 禁用 / `N` 最近 N 条                                              |
| `streaming`                                                              | `true`             | 根 agent 是否流式（子 agent 恒流式）                                              |
| `persist`                                                                | `true`             | 是否落库                                                                          |
| `reasoning`                                                              | `provider-default` | `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`                              |
| `temperature` `maxOutputTokens` `toolCallConcurrency` `timeout` `strict` | —                  | 省略即用 provider 默认；写非法值会被告警忽略                                      |
| `disableAttachment`                                                      | `false`            | true 时不把 `ctx.files` 与 `x-file` 字段转成 user message 附件                    |

---

## 3 子 agent 与工具

```yaml
tools:
  - { type: agent, path: "agents/writer.md", alias: writer } # 挂子 agent
  - { type: builtin, id: "builtin::read_file", alias: read_file }
  - { type: builtin, id: "mcp:files:*" } # MCP 整包
  - { type: builtin, id: "mcpq:brave:^search", alias: brave } # MCP 正则挑选
```

- `type: agent` 是**挂子 agent 的唯一方式**；编译期递归编译，循环引用报错。
- `path` 相对当前文件目录；`/` 开头才是 PAC 根。调用名只允许 `[a-zA-Z0-9_-]`，冲突自动加 `_2`。
- **子 agent 默认无跨调用记忆**（等效 `history: 0`）。需要同一父 run 内多次调用共享上下文 → 显式写 `history: -1` 或 `N`。
- MCP 批量语法：`mcp:<serverId>:*`（全量）、`mcpq:<serverId>:<regex>`（按**原始函数名**匹配，正则不加 `/.../`、不支持 inline flags）。
- `mcp:brave`（2 段）是"名叫 brave 的单个工具"，`mcp:brave:*`（3 段）才是整个 server——别混。
- **批量 MCP 未命中 / serverId 拼错 → 静默跳过**（只写 warn，不报错也不 toast）。现象是"工具明明该有却调不到"，第一反应查 serverId 与正则。
- server 工具 > 30 个时不要 `:*` 全挂，用 `mcpq` 精选或拆子 agent，否则工具目录膨胀、LLM 乱选。`mcp:*:*` 只用于调试，别留在交付文件里。
- `x-file` 文件字段：`inputs` 顶层字段可标 `x-file: true`（`string` 或 `string[]`），运行期自动转成 user message 附件。

---

## 4 最小骨架（格式锚点）

```markdown
---
name: writer
description: 按给定要点撰写报告正文，返回 markdown
history: 0
maxSteps: 5
inputs:
  type: object
  properties:
    topic: { type: string, description: 主题 }
    findings: { type: string, description: 研究要点 }
  required: [topic]
outputs:
  type: object
  properties:
    draft: { type: string, description: 最终 markdown 正文 }
---

# 角色

你是技术报告撰写人。

# 输入

用户消息（JSON）包含 `topic` 与 `findings` 字段。

# 流程

1. `findings` 为空 → 初稿模式；非空 → 修订模式。
2. 只使用 `findings` 中的事实，不新增未提供的信息。

# 输出

只返回完整 markdown，无开场白、不用代码块整体包裹。
```

---

## 5 写前自检（7 条）

1. front matter `---` 已闭合，含 `name` / `description` / `maxSteps`。
2. 所有字段名在本文件 §2 表内，没有拼写变体（如 `maxtokens`、`user_prompt`）。
3. `skills` / `knowledgeBases` 已列出的技能，没有在 `tools` 里再挂 `load_locskill` / `query_lockc`。
4. 子 agent 的 `inputs` 每个字段都有 `description`；`outputs` 写成"回复要点"而非强结构。
5. 子 agent 需要记忆时显式写了 `history: -1` 或 `N`。
6. MCP 批量引用未命中会静默跳过，交付前用日志确认 serverId 与正则。
7. 未在交付文件里保留 `mcp:*:*`。

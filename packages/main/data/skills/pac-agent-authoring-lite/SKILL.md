---
name: pac-agent-authoring-lite
description: PAC（Prompt-as-Code）agent 定义文件的格式速查精简版。只列"写文件时必须正确"的硬规则：front matter 字段与默认值、useTemplate 开关、正文可引用的变量、Handlebars helper 语法陷阱、子 agent 与工具挂载、userTemplate 使用时机、写前自检。当需要创建、修改、校验 .md agent 定义文件时加载；不含业务提示词写法与多 agent 拓扑设计。
---

# PAC 定义文件速查（维护用）

只回答两件事：**文件长什么样才合法**、**正文里写什么才渲染得出来**。
业务提示词怎么写、要几个 agent 怎么分工——不在本文件范围。

---

## 1 文件形状

```
---
name: xxx
description: 一句话；父 agent 靠这句话决定何时调用本 agent
useTemplate: true
maxSteps: 20
---
# 正文 —— 就是系统提示词本身
```

- 一个 `.md` = 一个 agent；front matter 必须用 `---` 闭合。
- front matter 里的**非保留字段**（自己加的任意键）会进入模板上下文，可在正文当变量用。
- 正文是提示词**源文本**，不是运行期展开结果。

---

## 2 第一硬规则：模板开关

> 正文里出现**任何** `{{...}}` / `{{{...}}}`——包括 `{{inputs.topic}}` 这种纯取值——就必须 `useTemplate: true`。

- 默认 `false`；此时占位符会**原样作为字面量**送给 LLM，运行期无法补救，只能改文件。
- 反过来说：正文没有任何占位符时，不要写 `useTemplate: true`（无害但无意义）。

---

## 3 front matter 字段

| 字段                                                                     | 默认               | 要点                                                                              |
| ------------------------------------------------------------------------ | ------------------ | --------------------------------------------------------------------------------- |
| `name`                                                                   | 文件名去 `.md`     | 展示名；子 agent 未给 `alias` 时也用作用调用名                                    |
| `description`                                                            | 自动生成           | **子 agent 必填且要精确**；父 LLM 据此选人                                        |
| `model`                                                                  | —                  | 字符串按正则解释                                                                  |
| `requireModel`                                                           | —                  | 按 key 取用户当前所选模型                                                         |
| `inputs`                                                                 | —                  | JSON Schema(object)→ 父工具参数；**每字段必须写 `description`**；根运行时被忽略   |
| `outputs`                                                                | —                  | JSON Schema(object)→ 追加成"回复要点"；子 agent 返回**自然语言**，不是 JSON       |
| `tools`                                                                  | —                  | 见 §7                                                                             |
| `skills`                                                                 | —                  | 技能 id 列表；编译期校验后自动注入 `load_locskill`，**不要**在 `tools` 里重复声明 |
| `knowledgeBases`                                                         | —                  | 知识库 id 列表；自动注入 `query_lockc`，同样不要重复声明                          |
| `useTemplate`                                                            | `false`            | 见 §2                                                                             |
| `userTemplate` / `userTemplatePath`                                      | —                  | 二者**互斥**；默认不写，见 §8                                                     |
| `setDefault`                                                             | `{}`               | `storage` 的兜底值表，键是 bare-key                                               |
| `maxSteps`                                                               | `30`               | 工具循环上限                                                                      |
| `history`                                                                | 根=全量；子=**0**  | `-1` 全量 / `0` 禁用 / `N` 最近 N 条                                              |
| `streaming`                                                              | `true`             | 根 agent 是否流式（子 agent 恒流式）                                              |
| `persist`                                                                | `true`             | 是否落库；`fullHistory` 依赖它为真                                                |
| `reasoning`                                                              | `provider-default` | `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`                              |
| `temperature` `maxOutputTokens` `toolCallConcurrency` `timeout` `strict` | —                  | 省略即用 provider 默认；写非法值会被告警忽略                                      |

**保留字段（被 strip 掉，正文里引用会渲染为空）**：
`name` `description` `inputs` `outputs` `tools` `skills` `knowledgeBases` `userTemplate` `userTemplatePath` `setDefault` `useTemplate` `maxSteps` `streaming` `persist` `reasoning` `history` `timeout` `temperature` `maxOutputTokens` `toolCallConcurrency` `strict` `requireModel` `model`

> 想在正文里写 agent 名字 → 加自定义字段 `displayName: 技术助手`，然后 `{{{displayName}}}`。**不要写 `{{name}}`。**

---

## 4 正文可用的变量

| 变量                  | 内容                                                            |
| --------------------- | --------------------------------------------------------------- |
| `project` / `command` | 项目上下文 / 命令对象（`{{command.body}}`、`{{command.args}}`） |
| `inputs`              | 运行期实际输入；`{{inputs.field}}`、`{{#each inputs}}`          |
| `outputs`             | 编译期 outputs schema；通常只做 `{{#if outputs}}` 判定          |
| 自定义 fm 字段        | 直接写键名引用                                                  |

`input` / `history`（无参）/ `fullHistory`（无参）/ `tool` / `setting` 已**预计算进上下文根**，所以 `{{setting.maxSteps}}`、`{{#if history}}` 这类路径访问合法，与 helper 调用等价。

---

## 5 Helper 清单

| Helper         | 写法                                                                       | 作用                                                                                           |
| -------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `input`        | `{{{input}}}`                                                              | 本次录入（结构化 inputs 序列化为 JSON，或根 agent 的用户原文）                                 |
| `storage`      | `{{{storage "key"}}}` / `{{{storage "key" "fallback"}}}`                   | 读 KV 存储；缺失时回退 `setDefault` → fallback → 空串                                          |
| `fileContent`  | `{{{fileContent "$style.md"}}}`                                            | 读文件为 UTF-8；失败时以错误串**替换该处**，不中断渲染                                         |
| `skillContent` | `{{{skillContent "skill:id"}}}` / `{{{skillContent "skill:id" "路径"}}}`   | 把 Skill 正文 / 扩展文件直接注入，**编译期生效、无额外工具调用**                               |
| `history`      | `{{{history}}}` / `{{{history "root"}}}` / `{{{history "agents/critic"}}}` | 当前 agent 历史 / 根会话全量历史 / 指定子 agent 的本次 run 快照                                |
| `fullHistory`  | `{{{fullHistory}}}`                                                        | 全量历史，且 assistant 内容被替换成**含思考与工具调用的完整 transcript**；**不截断、token 大** |
| `tool`         | `{{{tool}}}`                                                               | 编译期生成的工具目录（名称/参数/返回要点）                                                     |
| `setting`      | `{{setting.maxSteps}}`                                                     | 归一化后的运行设置                                                                             |
| `isTruthyFlag` | `{{#if (isTruthyFlag (storage "flag"))}}`                                  | 严格布尔归一化：`true`/`yes`/非 0 数字/对象 → true；`false`/`no`/`0`/空串/null → false         |

`fileContent` 路径前缀：

| 前缀                 | 相对位置                         |
| -------------------- | -------------------------------- |
| `"$xxx"`             | 当前 agent 源文件目录（可 `..`） |
| `"#xxx"`             | PAC 根                           |
| 无前缀               | 项目根                           |
| `"/xxx"`、`"C:\xxx"` | 系统绝对路径                     |

---

## 6 语法陷阱（写错就静默失效，不会报错）

1. **字符串参数必须加引号**：`{{{fileContent "$style.md"}}}`。写成 `{{{fileContent style}}}` 会把 `style` 当变量查找。
2. **helper 作另一个 helper 的参数必须加括号**：
   `{{#each (history "agents/critic")}}`、`{{#each (fullHistory)}}`、`{{#if (storage "k")}}`、`{{#if (isTruthyFlag (storage "k"))}}`。
   路径访问（`{{inputs.draft}}`、`{{#each inputs.issues}}`）不需要括号。
3. **`{{#if storage "x"}}` 非法**（`#if` 只吃一个参数，多写的被静默丢弃）。
4. **`{{(storage "k")}}` 非法**：subexpression 只能出现在别的 helper 参数位置。独立输出写 `{{{storage "k"}}}`。
5. **`storage` / `fileContent` / `skillContent` / `isTruthyFlag` 没有上下文兜底**，必须按 helper 语法调用；`{{storage}}` 无参会报错并渲染空串。
6. **开关判定必须用 `isTruthyFlag`**：`{{#if (storage "flag")}}` 会把字符串 `"false"` 判为真（非空字符串）。只判断"有没有提供"时才用裸 `{{#if storage...}}` 语义（如 `{{#if inputs.draft}}`）。
7. **不转义**：`{{x}}` 与 `{{{x}}}` 完全等价；三重只是表达"原样输出"的意图。
8. `{{history "<id>"}}` 的 `<id>` 是**编译 id**（相对 PAC 根的路径去 `.md`），不是 `name`、不是 `alias`。

---

## 7 子 agent 与工具

```yaml
tools:
  - { type: agent, path: "agents/writer.md", alias: writer } # 挂子 agent
  - { type: builtin, id: "builtin::read_file", alias: read_file }
  - { type: builtin, id: "mcp:files:*" } # MCP 整包
  - { type: builtin, id: "mcpq:brave:^search", alias: brave } # MCP 正则挑选
  - { type: search, query: "网页检索" } # 语义检索挂载，limit 默认 5
  - { type: mcp_local, transport: { type: stdio, command: node, args: [] }, include: [] }
```

- `type: agent` 是**挂子 agent 的唯一方式**；编译期递归编译，循环引用报错。
- `path` 相对当前文件目录；`/` 开头才是 PAC 根。调用名只允许 `[a-zA-Z0-9_-]`，冲突自动加 `_2`。
- **子 agent 默认无跨调用记忆**（等效 `history: 0`）。需要同一父 run 内多次调用共享上下文 → 显式写 `history: -1` 或 `N`。
- MCP 批量语法：`mcp:<serverId>:*`（全量）、`mcpq:<serverId>:<regex>`（按**原始函数名**匹配，正则不加 `/.../`、不支持 inline flags）。
- `mcp:brave`（2 段）是"名叫 brave 的单个工具"，`mcp:brave:*`（3 段）才是整个 server——别混。
- **批量 MCP 未命中 / serverId 拼错 → 静默跳过**（只写 warn，不报错也不 toast）。现象是"工具明明该有却调不到"，第一反应查 serverId 与正则。
- server 工具 > 30 个时不要 `:*` 全挂，用 `mcpq` 精选或拆子 agent，否则 `{{tool}}` 目录膨胀、LLM 乱选。`mcp:*:*` 只用于调试，别留在交付文件里。

---

## 8 userTemplate：默认不写

**默认行为（未声明 userTemplate）**：

- 子 agent → 用户消息 = `JSON.stringify(inputs, null, 2)`；
- 根 agent → 用户消息 = 用户原文。

这已经覆盖绝大多数需求。**"我想把 inputs 传给 LLM"不需要写 userTemplate。**

只有同时满足以下两条才写：

1. 该 agent 在同一父 run 内**被反复调用**（≥ 2 次），且
2. 每次的 `inputs.*` 内容都不同。

此时把**每次变化的部分**下移到 userTemplate，其余（角色、方法、稳定偏好、`fileContent` 风格文件、`skillContent` 正文）留在 system prompt，让 system prompt 变成常量、跨调用能命中 provider 缓存。

规则：

- `userTemplate` 与 `userTemplatePath` 互斥；四类合理场景：反复调用、自然语言包装、按 inputs 分支、字段裁剪。
- 外部 `userTemplatePath` 文件的 front matter **只允许 `setDefault`**，其余字段忽略；主 agent 自己的 `setDefault` 优先。
- 外部文件读失败或正文为空 → 自动降级为默认透传，不报错。
- 单次调用的 agent 把动态内容放 system prompt 同样有本次 run 内的缓存，不必为"缓存"而下移。

---

## 9 最小骨架（格式锚点）

```markdown
---
name: writer
description: 按给定要点撰写报告正文，返回 markdown
useTemplate: true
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

# 上下文

- 主题：{{{inputs.topic}}}
- 要点：{{{inputs.findings}}}
- 风格样例：{{{fileContent "#style.md"}}}

# 流程

1. `draft` 非空 → 修订模式；否则 → 初稿模式。
2. 只使用 `findings` 中的事实，不新增未提供的信息。

# 输出

只返回完整 markdown，无开场白、不用代码块整体包裹。
```

---

## 10 写前自检（12 条）

1. front matter `---` 已闭合，含 `name` / `description` / `maxSteps`。
2. 正文有任何 `{{...}}` → `useTemplate: true`。
3. 所有字段名在本文件 §3 表内，没有拼写变体（如 `maxtokens`、`user_prompt`）。
4. `fileContent` / `skillContent` 的路径或 id **加引号**。
5. helper 作参数加了括号；没有 `{{(helper ...)}}` 这种独立输出。
6. 开关判定用了 `isTruthyFlag`，没有直接 `{{#if (storage "flag")}}`。
7. 正文里没有 `{{name}}` / `{{description}}` 这类被 strip 的保留字段。
8. `skills` / `knowledgeBases` 已列出的技能，没有在 `tools` 里再挂 `load_locskill` / `query_lockc`。
9. 子 agent 的 `inputs` 每个字段都有 `description`；`outputs` 写成"回复要点"而非强结构。
10. 子 agent 需要记忆时显式写了 `history: -1` 或 `N`。
11. `{{skillContent "xxx"}}` 用到的 skill id 真实存在（不存在不会中断，但正文会出现 `[skillContent 错误: ...]`）。
12. `userTemplate` / `userTemplatePath` 未同时出现；若出现了，理由落在 §8 的两个条件上。

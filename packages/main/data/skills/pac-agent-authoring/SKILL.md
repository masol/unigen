---
name: pac-agent-authoring
description: 撰写、修改或审阅 PAC 格式的 agent 定义文件（.md —— front matter + Handlebars 系统提示词模板）。当用户要求创建新 agent、定义/调整 agent 的输入输出契约、挂载工具或子 agent、附加技能/知识库、或使用模板 helper 预取静态内容以避免运行期工具调用时加载本 skill。覆盖 PAC 文件结构、front matter 全部字段、Handlebars helper 清单与语法、userTemplate 使用策略。
---

# PAC 定义文件说明书

PAC（Prompt-as-Code）用**一个 `.md` 文件定义一个 agent**。本说明书描述：**文件格式、字段语义、正文可用的 Handlebars helper 与其语法**，以及**用户模板的使用策略**。

---

## 1. 文件构成

```
┌───────────────────────────────────────────────────────┐
│ ---                                                    │
│ name: 我的 Agent                                       │ ← front matter（YAML）
│ description: ...                                       │   元数据 / 契约 / 能力 / 运行开关
│ useTemplate: true                                      │   除保留字段外，全部进入渲染 context
│ tools: [...]                                           │
│ ---                                                    │
│                                                        │
│ # 角色与身份                                           │ ← body
│ ...                                                    │   Handlebars 系统提示词模板
│ {{{storage "user_profile" "默认：简洁"}}}               │   useTemplate=true 时渲染
└───────────────────────────────────────────────────────┘
```

- **front matter**：YAML，声明元数据、契约、能力、运行开关。
- **body**：系统提示词。`useTemplate: true` → Handlebars 渲染；`false` → 原文直送。
- **userTemplate / userTemplatePath**：可选。**默认不声明**（见 §5）。

> ⚠️ **最易踩的坑**：body 里出现任何 `{{...}}` / `{{{...}}}`，就必须 `useTemplate: true`。默认是 `false`，且是编译期真相源，运行期不可覆盖。

---

## 2. Front Matter 字段表

所有字段有合理默认值，可全部省略。

### 2.1 元数据

| 字段           | 类型                    | 默认               | 说明                                                           |
| -------------- | ----------------------- | ------------------ | -------------------------------------------------------------- |
| `name`         | string                  | 文件名（去 `.md`） | 展示名；子 agent 未指定 `alias` 时也作为调用名                 |
| `description`  | string                  | 自动生成           | **父 agent 的 LLM 据此判断何时调用**，子 agent 须精确          |
| `model`        | string（正则） / object | —                  | 静态模型选择                                                   |
| `requireModel` | string                  | —                  | 从 `ctx.settings.userSelModel` 按 key 取 `ProviderID::ModelID` |

### 2.2 输入 / 输出契约（作为子 agent 时生效）

| 字段      | 类型                  | 说明                                                                                 |
| --------- | --------------------- | ------------------------------------------------------------------------------------ |
| `inputs`  | JSON Schema（object） | 转为父工具的参数 schema，每个字段都应写 `description`                                |
| `outputs` | JSON Schema（object） | 转为"最终回复要点"，追加到本 agent 系统提示词末尾；引导 LLM 用**自然语言**覆盖这些点 |

- **作为根 agent 运行时**，`inputs` / `outputs` 不参与组装（运行时被忽略，仅一条 warning）。声明本身是合法的——改作子 agent 复用时立即生效。
- 若确定该文件**只作为根 agent** 使用，可以不写 `inputs` / `outputs`。
- 子 agent 的**返回是自然语言文本**，不是 JSON；父 agent 直接阅读，不做解析。

### 2.3 能力挂载

| 字段             | 类型              | 说明                                               |
| ---------------- | ----------------- | -------------------------------------------------- |
| `tools`          | `PacToolConfig[]` | 工具/子 agent，见 §6                               |
| `skills`         | `string[]`        | 技能 id；编译期校验后自动注入 `load_locskill` 工具 |
| `knowledgeBases` | `string[]`        | 知识库 id；编译期校验后自动注入 `query_lockc` 工具 |

### 2.4 模板

| 字段               | 类型    | 默认        | 说明                                                  |
| ------------------ | ------- | ----------- | ----------------------------------------------------- |
| `useTemplate`      | boolean | **`false`** | 是否启用 Handlebars 渲染；用了任何 helper 必须 `true` |
| `userTemplate`     | string  | —           | 内联用户模板（与 `userTemplatePath` 互斥），见 §5     |
| `userTemplatePath` | string  | —           | 外部用户模板（与 `userTemplate` 互斥），见 §5         |
| `setDefault`       | object  | `{}`        | `storage` helper 的默认值表（bare-key，不带前缀）     |

### 2.5 运行开关

| 字段                  | 类型                                                     | 默认                 | 说明                                                                                  |
| --------------------- | -------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------- |
| `maxSteps`            | positive int                                             | `30`                 | 工具循环最大步数                                                                      |
| `streaming`           | boolean                                                  | `true`               | 根 agent 是否流式；子 agent 恒流式                                                    |
| `persist`             | boolean                                                  | `true`               | 是否落库 messages / trace                                                             |
| `reasoning`           | enum                                                     | `"provider-default"` | `provider-default` / `none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` |
| `history`             | `-1` / `0` / `N` / `null`                                | 见下                 | 历史加载策略                                                                          |
| `timeout`             | number 或 `{totalMs?, stepMs?, firstChunkMs?, chunkMs?}` | —                    | provider 超时；非法值告警忽略                                                         |
| `temperature`         | number ≥ 0                                               | —                    | 省略则用 provider 默认                                                                |
| `maxOutputTokens`     | positive int                                             | —                    | 省略则用 provider 默认                                                                |
| `toolCallConcurrency` | positive int                                             | —                    | 省略则用 AI SDK 默认                                                                  |
| `strict`              | boolean                                                  | —                    | 严格工具调用模式                                                                      |

**`history` 语义**：

| 值              | 根 agent  | 子 agent                   |
| --------------- | --------- | -------------------------- |
| `null` / 未声明 | 全量历史  | **等效 0**（无跨调用记忆） |
| `-1`            | 全量历史  | 全量内存历史               |
| `0`             | 禁用历史  | 禁用历史                   |
| `N > 0`         | 最近 N 条 | 最近 N 条                  |

> 子 agent 默认"跨调用无记忆"是为无状态 worker 设计；同一父 run 内需累积上下文的子 agent，须显式 `history: -1` 或 `N`。

---

## 3. 渲染 Context（body 里可直接引用的变量）

**保留字段**（不进入 context）：`name` / `description` / `inputs` / `outputs` / `tools` / `skills` / `knowledgeBases` / `useTemplate` / `userTemplate` / `userTemplatePath` / `setDefault` / `maxSteps` / `streaming` / `persist` / `reasoning` / `history` / `timeout` / `temperature` / `maxOutputTokens` / `toolCallConcurrency` / `strict` / `requireModel` / `model`。

**框架预置根变量**：

| 变量      | 内容                                 | 用途                                                 |
| --------- | ------------------------------------ | ---------------------------------------------------- |
| `project` | `ctx.prj`                            | 项目上下文；`{{project.xxx}}` 路径访问               |
| `command` | `ctx.cmd`                            | 命令对象；`{{command.body}}` / `{{command.args}}`    |
| `inputs`  | 结构化输入对象（父传入 / 空对象）    | `{{inputs.field}}` 路径访问；`{{#each inputs}}` 迭代 |
| `outputs` | 声明的 `outputs` schema（或 `null`） | 通常用于 `{{#if outputs}}` 判定                      |

**自定义 front matter 字段**直接进入 context 根：

```markdown
---
name: my-agent
audience: 技术团队
---

你是面向 {{{audience}}} 的助手。
```

---

## 4. Handlebars Helper 完整清单

每次渲染时通过闭包注入，按 run / 按 agent 隔离。

| Helper        | 语法                                                                      | 返回值             | 用途                                                                                   |
| ------------- | ------------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------- |
| `storage`     | `{{{storage "key"}}}`<br>`{{{storage "key" "fallback"}}}`                 | `JsonValue`        | 读 PrjDB KV 存储。查找顺序：存储 → `setDefault` → fallback → 空串。**key 是 bare-key** |
| `fileContent` | `{{{fileContent "path"}}}`                                                | `string`           | 读文件为 UTF-8。失败时错误信息串替换正文中该处，不中断渲染                             |
| `history`     | `{{{history}}}`<br>`{{{history "root"}}}`<br>`{{{history "<agent-id>"}}}` | `ModelMessage[]`   | 见 §4.1                                                                                |
| `setting`     | `{{setting.maxSteps}}` 等路径访问                                         | `ResolvedSettings` | 当前 agent 的运行设置对象                                                              |

### 4.1 `history` 的三个 scope

| 调用                         | 内容                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------- |
| `{{{history}}}`              | **当前 agent** 的历史（受 `settings.history` 约束：root 默认全量，子 agent 默认空）    |
| `{{{history "root"}}}`       | **根会话完整历史**（不受 `settings.history` 约束；排除本轮 user / assistant 占位消息） |
| `{{{history "<agent-id>"}}}` | 指定**子 agent 在当前根 run 内的内存快照**                                             |

`<agent-id>` = **`compiled.id`** = 相对 `rootBase` 的路径去 `.md`。例如入口 `pac/index.md`，子文件 `pac/agents/critic.md` 的 id 是 `agents/critic`（**不是** `name` / `alias`）。

`"root"` 是保留 key；若某子 agent 的 id 恰为 `root`，`{{history "root"}}` 永远指向根会话。

返回 `ModelMessage[]`（`{ role, content }`）。**不能直接 `{{{history}}}` 输出**（会得到 `[object Object]`），必须迭代或取 `.length`：

```hbs
{{#each ( history "agents/critic" )}}
- {{role}}: {{content}}
{{/each}}

{{#if ( history "agents/critic" ).length}}…{{/if}}
```

### 4.2 `fileContent` 路径前缀

| 前缀                  | 落点                                                                             |
| --------------------- | -------------------------------------------------------------------------------- |
| `"$xxx"`              | 相对**当前 agent 源文件目录**（`compiled.base`），可 `..` 上溯至项目根（不越出） |
| `"#xxx"`              | 相对 **PAC 根**（`compiled.rootBase`），不越出                                   |
| 无前缀                | 相对**项目根**（不允许 `..` 逃逸项目根）                                         |
| `"/xxx"` / `"C:\xxx"` | 系统绝对路径                                                                     |

- 参数**必须是加引号的字符串字面量**：`{{{fileContent "$style.md"}}}`。写成 `{{{fileContent style}}}` 会被当作变量名查找（通常为空）。

---

## 5. 用户模板：默认不写

**推荐做法：不声明 `userTemplate` / `userTemplatePath`。**

### 5.1 默认行为（无 userTemplate 时）

| 场景                        | 用户消息内容                                           |
| --------------------------- | ------------------------------------------------------ |
| 子 agent（父传入 `inputs`） | `JSON.stringify(inputs, null, 2)` —— 结构化字段的 JSON |
| 根 agent（用户原始录入）    | `ctx.cmd.body` —— 用户输入原文                         |

无论 `useTemplate` 是 `false` 还是 `true`，**默认行为一致**：内部把输入值直接作为 user message。这对 95% 场景是正确选择。

### 5.2 何时才需要自定义 userTemplate

只有当 user message 需要**超出"裸 inputs / 裸用户输入"的加工**时：

1. **自然语言包装**：`请就以下主题写作：{{inputs.topic}}`
2. **字段裁剪 / 映射**：inputs 有 20 个字段，user message 只挑 3 个供 LLM 专注
3. **按 inputs 分支**：`{{#if inputs.draft}}修订模式{{else}}初稿模式{{/if}}`
4. **注入 inputs 之外的动态内容**：`{{{storage "today"}}}`、`{{{fileContent "$live.md"}}}`、`{{{history "agents/critic"}}}`

**常见反例**（不需要自定义 userTemplate）：

- "我想把 inputs 传给 LLM" → 默认已经做了
- "我需要在提示词里引用 inputs 的某个字段" → 在 system prompt 里用 `{{inputs.foo}}` 即可
- "inputs 每次不同所以要写模板" → inputs 变化由参数占位**自动**反映，无需 userTemplate

### 5.3 系统模板 vs 用户模板

- **渲染时机一致**：system 与 user message 都在**每次 agent 调用开始时**由同一个 `renderPrompts` 一次性渲染。之后整段多步工具循环内，两者都不再变化。
- **为什么把动态内容放在 user message 里，而不是 system prompt**：
  - system prompt 内容稳定 → provider 通常可缓存 → 重复调用省 token
  - user message 每次可能不同 → 通常不被缓存 → 天然适合放"本次调用特有"的内容
  - 把动态内容放 system prompt 会**破坏 prompt cache**，是反模式

**工程惯例**（非机制强制，但强烈推荐）：

|          | System prompt                        | User message                                            |
| -------- | ------------------------------------ | ------------------------------------------------------- |
| 放什么   | 角色、方法、约束、Few-shot、静态样例 | 本次调用的具体任务/数据、动态上下文                     |
| 稳定性   | 跨调用稳定（同 agent、同 run 内）    | 每次调用可能不同                                        |
| 何时会变 | 只有代码/模板改动                    | 每次 inputs 不同、或 `storage` / `fileContent` 内容变了 |

### 5.4 userTemplatePath 与 setDefault

- `userTemplate` 与 `userTemplatePath` **不可同时声明**（编译期抛错）。
- 外部文件 front matter **只允许 `setDefault`**（其它字段忽略）。其中的键合并到本 agent 的 `ownDefaults`；主 agent 自己的 `setDefault` **优先**。
- 外部文件读取失败、或正文为空 → 自动降级为默认透传行为。

---

## 6. 多 Agent 组合（`tools` 字段）

`type: agent` 是**挂载子 agent 的唯一方式**。

```yaml
tools:
  - type: agent
    path: "agents/writer.md" # 相对当前 agent 源文件目录；"/" 开头相对 PAC 根
    alias: "writer" # 调用名（可省略，缺省用子 agent 的 name）
```

- 编译期递归编译 `path` 指向的文件，形成内嵌 `CompiledPacAgent`；循环引用抛错。
- 调用名只允许 `[a-zA-Z0-9_-]`；冲突时自动加 `_2` / `_3` 后缀。
- 子 agent 的 `id`（用于 `{{history "<id>"}}` 与 trace）= **相对 `rootBase` 的路径去 `.md`**。

### 6.1 其它工具类型

| type        | 形状                                                | 用途                                                                                          |
| ----------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `builtin`   | `{ id: string, alias?: string }`                    | 引用全局工具库。匹配优先级：全局 id → 唯一 llmName → 唯一原始 name → 唯一 `mcp:<name>` 简写   |
| `search`    | `{ query: string, limit?: number }`                 | 编译期在全局工具库按语义检索（默认 `limit: 5`），命中全部挂载                                 |
| `mcp_local` | `{ transport, include?: string[], alias?: string }` | 本 agent 专属 MCP。编译期探测元数据（3 秒超时），运行期再连接；`include` 未指定时挂载全部工具 |

```yaml
# transport 三种
transport: { type: stdio, command: "node", args: [...], env: {...}, cwd: "..." }
transport: { type: http,  url: "https://...", headers: {...} }
transport: { type: sse,   url: "https://...", headers: {...} }
```

### 6.2 技能 / 知识库自动注入

`skills` / `knowledgeBases` 中有效 id ≥ 1 时，编译期自动注入固定名字的工具，**不需要在 `tools` 里重复声明**：

| 字段             | 自动注入        | 参数                                               |
| ---------------- | --------------- | -------------------------------------------------- |
| `skills`         | `load_locskill` | `{ id: 枚举可用技能 id, path?: 扩展文件相对路径 }` |
| `knowledgeBases` | `query_lockc`   | `{ query, id?, limit? }`（limit 默认 5，最大 20）  |

---

## 7. 模板的核心作用：一次性预取，替代运行期工具

`storage` / `fileContent` / `history` 等 helper 在 agent 调用开始时求值，把内容一次性注入 system prompt 或 user message。相比"运行期再通过工具调用读取"：

| 需求                    | 模板方式                                | 运行期方式                 |
| ----------------------- | --------------------------------------- | -------------------------- |
| 风格指南 / 长样例       | `{{{fileContent "$style.md"}}}`         | 让 LLM 调 `read_file`      |
| 用户偏好 / 配置         | `{{{storage "user_profile" "默认值"}}}` | 让 LLM 调 storage 查询工具 |
| 参照子 agent 上一轮轨迹 | `{{{history "agents/critic"}}}`         | 让父再 invoke 一次子 agent |
| 默认值                  | `setDefault` + `storage` fallback       | LLM 自行推理"若无值则 X"   |

**收益**：省 token（无 tool round-trip）、省 step（`maxSteps` 留给真正需要外部世界的工具）、降 LLM 认知负担（信息已在 prompt 里）。

**编写原则**：静态可预取 → 用 helper 注入；动态需要外部交互 → 留给运行期工具。

---

## 8. 语法要点（避免常见错误）

### 8.1 转义等价

编译期统一 `noEscape: true`，`{{x}}` 与 `{{{x}}}` **完全等价**。三重大括号并非必须，但推荐用于表达"原始输出"意图。

### 8.2 路径访问 vs helper 调用

- **路径访问**（访问 context 对象字段）：不加括号。
  - `{{inputs.foo}}`、`{{project.xxx}}`、`{{command.body}}`
  - `{{#each inputs.issues}}…{{/each}}`（`inputs.issues` 是数组）
  - `{{#if inputs.draft}}…{{/if}}`
- **helper 调用**：独立使用时直接写；作为另一个 helper 的参数时**必须加括号**（subexpression）。
  - 独立：`{{{storage "key"}}}`、`{{{fileContent "$style.md"}}}`
  - 作参数：`{{#each ( history "agents/critic" )}}…{{/each}}`
  - 无参 helper 作参数：`{{#if ( history )}}…{{/if}}`（也可直接 `{{#if history}}`，因为无参 helper 的预计算值同时在 context 里；**推荐统一用括号**）

### 8.3 空值行为

- `{{#each undefinedOrEmptyArray}}` → 静默输出空串，**不报错**。
- `{{#if undefinedOrEmpty}}` → falsy 分支。
- 未定义的路径变量 → 空串。

### 8.4 `history` 数组不能直接输出

`{{{history}}}` 返回数组，直接输出会得到 `[object Object]`。必须：

- `{{#each ( history "agents/critic" )}}…{{/each}}`（迭代）
- `{{#if ( history "agents/critic" ).length}}…{{/if}}`（判断非空）

---

## 9. 骨架示例

### 9.1 子 agent 标准骨架

```markdown
---
name: writer
description: 撰写或修订报告；返回 markdown 正文
useTemplate: true
history: 0
maxSteps: 5
inputs:
  type: object
  properties:
    topic: { type: string, description: 主题 }
    findings: { type: string, description: 研究要点 }
    draft: { type: string, description: 待修订草稿（修订模式提供） }
    issues: { type: array, items: { type: string }, description: 任务清单（修订模式） }
  required: [topic]
outputs:
  type: object
  properties:
    draft: { type: string, description: 最终 markdown 报告正文 }
  required: [draft]
---

# 角色与身份

你是技术报告撰写人。

# 上下文（预取，避免运行期再查）

- 风格样例：{{{fileContent "#style.md"}}}
- 主题：{{{inputs.topic}}}
- 研究要点：{{{inputs.findings}}}
- 待修订草稿：{{{inputs.draft}}}
- 待修项：
  {{#each inputs.issues}}
- {{this}}
  {{/each}}

# 推理流程

1. 判断模式：`draft` 非空 → 修订；否则 → 初稿。
2. 修订：逐条处理 `issues`；不动其它部分；不新增未在 `findings` 中的事实。
3. 初稿：按"摘要 / 主要发现 / 分析 / 结论 / 参考资料"组织。

# 输出格式

`draft` 返回完整 markdown；无开场白、不用代码块整体包裹。

> **强制约束：标题即正文起点，不夹带任何元评论。**
```

**关键点**：

- 未声明 `userTemplate` —— 默认即把 `inputs` 传给 LLM，足够
- `history: 0` —— 无状态 worker
- `{{{fileContent "#style.md"}}}` —— 相对 PAC 根
- `{{inputs.xxx}}` 路径访问，无括号
- `{{#each inputs.issues}}` 路径访问，无括号

### 9.2 根 agent 骨架

```markdown
---
name: 研究报告生成器
description: 给定主题，先检索→撰写→审校→最多两轮修订；返回最终报告
useTemplate: true
maxSteps: 25
history: -1
reasoning: high
tools:
  - type: agent
    path: "agents/web_researcher.md"
    alias: researcher
  - type: agent
    path: "agents/writer.md"
    alias: writer
  - type: agent
    path: "agents/critic.md"
    alias: critic
---

# 角色与身份

你是「研究报告生成器」的总编排者。

# 推理流程

1. 抽取主题与受众（缺失则"泛读者 / 1200–2000 字"）。
2. 调 `researcher` 检索 → 拿 findings/sources。
3. 调 `writer` 初稿 → 拿 draft。
4. 调 `critic` 审校 → 拿 issues/suggestions。
5. issues 非空 → 送回 `writer` 修订；≤ 2 轮。
6. 直接输出最终 draft。

# 输出格式

直接返回 markdown 报告，从 `# 标题` 开始。

> **强制约束：不带开场白、不带推理日志、不用代码块整体包裹。**
```

**关键点**：

- 未声明 `inputs` / `outputs`（根 agent 不需要，会运行时忽略）
- 未声明 `userTemplate`（用户输入原文直送 LLM，正确）
- `history: -1` —— 多轮对话保留全量
- 子 agent 用 `alias` 命名工具调用

### 9.3 使用 userTemplate 的例子（多步 + 动态内容）

仅当 user message 需要超过"裸 inputs"的信息时：

```markdown
---
name: daily_briefer
useTemplate: true
history: 0
userTemplatePath: "daily_briefer.user.md" # 外部模板
inputs:
  type: object
  properties:
    topic: { type: string, description: 简报主题 }
  required: [topic]
---

（system prompt 略）
```

外部文件 `daily_briefer.user.md`：

```markdown
---
setDefault:
  user_tone: "简洁客观"
---

请就以下主题生成简报：{{inputs.topic}}

本次参考材料：
{{{storage "today_feed"}}}

用户偏好语气：{{{storage "user_tone"}}}
```

**为什么这里必须用 userTemplate**：

- `{{storage "today_feed"}}` 每次子 agent 调用时可能不同，且不属于 inputs
- `{{storage "user_tone"}}` 来自 `setDefault` 优先 + KV 存储覆盖
- 若放 system prompt，会破坏 prompt cache

---

## 10. 校验清单

- [ ] body 里出现任何 `{{...}}` / `{{{...}}}` → `useTemplate: true`。
- [ ] `fileContent` 路径参数**加引号**。
- [ ] `userTemplate` 与 `userTemplatePath` 未同时声明。
- [ ] 外部 `userTemplatePath` 文件 front matter 只含 `setDefault`。
- [ ] 子 agent 的 `path` 相对当前 agent 目录；`/` 开头才是相对 PAC 根。
- [ ] 需要同一父 run 内跨调用记忆的子 agent 显式写 `history: -1` 或 `N`（默认等效 0）。
- [ ] `{{history "<id>"}}` 中的 `<id>` = **编译 id**（相对 rootBase 的路径去 `.md`），**不是** `name` / `alias`。
- [ ] 有参 helper 作另一 helper 参数时用了括号：`{{#each ( history "agents/critic" )}}`。
- [ ] 路径访问未加括号：`{{inputs.foo}}`、`{{#each inputs.issues}}`。
- [ ] `{{{history}}}` 未直接输出（数组），走 `#each` 或 `.length`。
- [ ] 静态可预取内容（风格、偏好、历史、存储）已用 helper 注入。
- [ ] `skills` / `knowledgeBases` 已自动注入的 `load_locskill` / `query_lockc` **未**在 `tools` 里重复声明。
- [ ] 子 agent 的 `inputs` 每个字段都有 `description`；`outputs` 是"答复要点"而非强结构。
- [ ] **默认未写 `userTemplate`**；若写了，确认 user message 确实需要超出"裸 inputs"的加工。

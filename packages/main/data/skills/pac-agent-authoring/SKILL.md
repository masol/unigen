---
name: pac-agent-authoring
description: 在创建、编写、修改或审查 PAC（Prompt-as-Code）agent 定义文件（.md）时使用。覆盖 front matter 字段（name、description、inputs/outputs、tools、skills、knowledgeBases、useTemplate、history、maxSteps 等）、Handlebars 系统提示词与用户模板、storage/fileContent/skillContent/history/fullHistory/input/tool/setting/isTruthyFlag helper、子 agent 挂载、MCP 批量工具引用、模板渲染规则与校验清单。当用户提到 PAC agent、agent 定义、子 agent、useTemplate、fileContent、skillContent、history/fullHistory helper、isTruthyFlag、MCP 批量引用，或要求按 PAC 说明书生成/检查 .md agent 时加载。
---

# PAC 定义文件说明书

PAC（Prompt-as-Code）用**一个 `.md` 文件定义一个 agent**。本说明书只描述：**文件格式、字段语义、以及正文可用的 Handlebars 能力与语法**。不涉及业务提示词写法、多 agent 拓扑决策——那些是使用者的工作。

---

## 1. 文件构成

```
┌───────────────────────────────────────────────────────┐
│ ---                                                    │
│ name: 我的 Agent                                       │ ← front matter (YAML)
│ description: ...                                       │   元数据 / 契约 / 能力 / 运行开关
│ useTemplate: true                                      │   不参与渲染（非保留字段回灌 context）
│ tools: [...]                                           │
│ ---                                                    │
│                                                        │
│ # 角色与身份                                           │ ← body
│ ...                                                    │   Handlebars 系统提示词模板
│ {{{storage "user_profile" "默认：简洁"}}}               │   useTemplate=true 时渲染
│ {{{fileContent "$style.md"}}}                          │
└───────────────────────────────────────────────────────┘
```

| 组成                                | 作用                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| **front matter**                    | YAML 声明：名称、描述、输入/输出契约、工具/子 agent、技能、知识库、运行开关。  |
| **body**                            | 系统提示词。`useTemplate: true` → Handlebars 渲染；`false`（默认）→ 原文直送。 |
| **userTemplate / userTemplatePath** | 可选的用户消息模板。**默认不声明，见 §6**。                                    |

> ⚠️ **最易踩的坑**：body 里出现**任何** `{{...}}` / `{{{...}}}`（包括 `{{inputs.topic}}` 这种纯路径访问，不仅是 helper 调用）就必须 `useTemplate: true`。默认是 `false`，此时它们会原样作为字面量送入 LLM。这是编译期唯一真相源，运行期不可覆盖。

---

## 2. Front Matter 字段表

所有字段有合理默认值，可全部省略。

### 2.1 元数据

| 字段           | 类型                    | 默认               | 说明                                                           |
| -------------- | ----------------------- | ------------------ | -------------------------------------------------------------- |
| `name`         | string                  | 文件名（去 `.md`） | 展示名；子 agent 未指定 `alias` 时也用其作为调用名             |
| `description`  | string                  | 自动生成           | **父 agent 的 LLM 据此判断何时调用**，子 agent 必填且要精确    |
| `model`        | string（正则） / object | —                  | 静态模型选择；字符串按 `new RegExp(...)` 处理                  |
| `requireModel` | string                  | —                  | 从 `ctx.settings.userSelModel` 按 key 取 `ProviderID::ModelID` |

### 2.2 输入 / 输出契约（作为子 agent 时生效）

| 字段      | 类型                  | 说明                                                                                 |
| --------- | --------------------- | ------------------------------------------------------------------------------------ |
| `inputs`  | JSON Schema（object） | 转为父工具的参数 schema。字段都应有 `description`                                    |
| `outputs` | JSON Schema（object） | 转为"最终回复要点"，追加到本 agent 系统提示词末尾；引导 LLM 用**自然语言**覆盖这些点 |

- 当本 agent **作为根运行**时：`inputs` / `outputs` 不参与组装，**运行时被忽略**。声明本身合法，改作子 agent 复用时立即生效。
- 子 agent 的**返回是自然语言文本**，不是 JSON；父 agent 直接阅读，不做解析。

### 2.3 能力挂载

| 字段             | 类型              | 说明                                                     |
| ---------------- | ----------------- | -------------------------------------------------------- |
| `tools`          | `PacToolConfig[]` | 附加工具/子 agent，§7（含 MCP 批量引用，见 §7.1 内小节） |
| `skills`         | `string[]`        | 技能 id；编译期校验后自动注入 `load_locskill` 工具       |
| `knowledgeBases` | `string[]`        | 知识库 id；编译期校验后自动注入 `query_lockc` 工具       |

> `skills` 与 `{{skillContent}}`（§4.4）是两条互补的 Skill 使用路径，二者可以共存。

### 2.4 模板

| 字段               | 类型    | 默认        | 说明                                                                                                              |
| ------------------ | ------- | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `useTemplate`      | boolean | **`false`** | 是否启用 Handlebars 渲染。只要 body 中出现任何 `{{...}}` / `{{{...}}}`（含路径访问与 helper 调用），就必须 `true` |
| `userTemplate`     | string  | —           | 内联用户模板（与 `userTemplatePath` 互斥）                                                                        |
| `userTemplatePath` | string  | —           | 外部用户模板（与 `userTemplate` 互斥）                                                                            |
| `setDefault`       | object  | `{}`        | `storage` helper 的默认值表（bare-key，不带前缀）                                                                 |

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

> 子 agent 的默认语义"跨调用无记忆"是为无状态 worker 设计。需要同一父 run 内的多次调用共享上下文的子 agent，须显式 `history: -1` 或 `N`。

---

## 3. 渲染 Context（body 里可直接引用的变量）

**保留字段**（由 `stripReserved` 剔除，**不**进入 context 根）：`name` / `description` / `inputs` / `outputs` / `tools` / `skills` / `knowledgeBases` / `userTemplate` / `userTemplatePath` / `setDefault` / `useTemplate` / `maxSteps` / `streaming` / `persist` / `reasoning` / `history` / `timeout` / `temperature` / `maxOutputTokens` / `toolCallConcurrency` / `strict` / `requireModel` / `model`。

> **为什么要剔除**：`inputs` / `outputs` 在渲染 context 里已有**语义完全不同**的同名项（`inputs` = 运行期实际输入值；`outputs` = 编译期 schema）。若把 front matter 的原始值也塞进去，后者会**覆盖前者**——这是真实的数据丢失 bug，不是设计偏好。settings 类字段（`maxSteps` / `history` / `reasoning` / ...）之所以剔除，是因为它们已经过 `resolveSettings` 归一化（有默认值 / 合法性钳制 / 非法值忽略），模板里应该通过 `{{setting}}`（§4）读取归一化后的值，而不是读取可能非法的原始 fm 值。

**框架预置根变量**：

| 变量      | 值                                                  | 用途                                                 |
| --------- | --------------------------------------------------- | ---------------------------------------------------- |
| `project` | `ctx.prj`                                           | 项目上下文；`{{project.xxx}}` 路径访问               |
| `command` | `ctx.cmd`                                           | 命令对象；`{{command.body}}` / `{{command.args}}`    |
| `inputs`  | 结构化输入对象（父传入 / 空对象）                   | `{{inputs.field}}` 路径访问；`{{#each inputs}}` 迭代 |
| `outputs` | 声明的 `outputs` schema（`config.outputs ?? null`） | 通常是 `{{#if outputs}}` 判定                        |

**预计算值（走路径访问即可，与 helper 调用等价）**：`input` / `history`（无参形式）/ `fullHistory`（无参形式）/ `tool` / `setting`。也就是说，`{{input}}` 和 `{{{input}}}` 等价；`{{setting.maxSteps}}` 走路径访问是合法的（因为 `setting` 值预先放入了 context 根），与 `{{#with setting}}{{maxSteps}}{{/with}}` 效果一致。

**保留字段以外的 front matter 字段**也直接进入 context 根（供模板直接引用）：

```markdown
---
name: my-agent
displayName: 技术助手 # ← 非保留字段（自定义）
audience: 技术团队 # ← 非保留字段（自定义）
---

你是 {{{displayName}}}，面向 {{{audience}}} 的助手。
```

> 如果需要在模板里引用 agent 名，请**不要**写 `{{name}}`（被剔除，会渲染为空），而是添加自定义字段（如 `displayName: xxx`）后引用。

---

## 4. Handlebars Helper 完整清单

分两类：

- `input` / `storage` / `fileContent` / `skillContent` / `history` / `fullHistory` / `tool` / `setting` 由 `template.ts` 每次渲染时通过闭包注入，**按 run / 按 agent 隔离**；
- `isTruthyFlag` 注册在 Handlebars 全局（`local/helpers.ts`），**对所有模板可见**，不依赖运行期 ctx / state / compiled。

| Helper         | 语法                                                                          | 返回值             | 用途                                                                                                                                                |
| -------------- | ----------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`        | `{{{input}}}`                                                                 | `string`           | 用户当前录入（结构化 inputs 序列化为 JSON，或根 agent 的 `ctx.cmd.body`）                                                                           |
| `storage`      | `{{{storage "key"}}}`<br>`{{{storage "key" "fallback"}}}`                     | `JsonValue`        | 读 PrjDB KV 存储；缺失时回退 `setDefault` → fallback → 空串。**key 是 bare-key**                                                                    |
| `fileContent`  | `{{{fileContent "path"}}}`                                                    | `string`           | 读文件为 UTF-8；失败时**错误信息串**替换该处，不中断渲染。见 §4.3                                                                                   |
| `skillContent` | `{{{skillContent "skill-id"}}}`<br>`{{{skillContent "skill-id" "path"}}}`     | `string`           | 把 Skill 正文 / 扩展文件直接注入提示词。见 §4.4                                                                                                     |
| `history`      | `{{{history}}}`<br>`{{{history "root"}}}`<br>`{{{history "<sub-agent-id>"}}}` | `ModelMessage[]`   | 见 §4.1                                                                                                                                             |
| `fullHistory`  | `{{{fullHistory}}}`<br>`{{{fullHistory "root"}}}`                             | `ModelMessage[]`   | 从 PrjDB 读全量历史，assistant 内容替换为 transcript。见 §4.2                                                                                       |
| `tool`         | `{{{tool}}}`                                                                  | `string`           | 编译期生成的工具目录（描述 / 参数 / 返回要点），供 LLM 阅读                                                                                         |
| `setting`      | `{{setting.maxSteps}}`（路径访问）<br>`{{#with setting}}...{{/with}}`         | `ResolvedSettings` | 当前 agent 归一化后的运行设置对象（§2.5 各字段）                                                                                                    |
| `isTruthyFlag` | `{{{isTruthyFlag value}}}`<br>`{{#if (isTruthyFlag x)}}`                      | `boolean`          | 严格布尔归一化（见 §4.5）：`"true"` / `"yes"` / 非 0 数字 / boolean true → `true`；`"false"` / `"no"` / `0` / 空串 / `null` / `undefined` → `false` |

**关键区别**：

- `input` / `history`（无参）/ `fullHistory`（无参）/ `tool` / `setting` 这些**无参 helper** 的值**同时**被预计算并放入 context 根，因此既能以 helper 语法调用，也能直接路径访问。写 `{{setting.maxSteps}}` 与 `{{#with setting}}{{maxSteps}}{{/with}}` 效果一致。
- `storage` / `fileContent` / `skillContent` 是**纯 helper**，没有 context 兜底。它们必须按 helper 语法使用（带参形式 `{{storage "k"}}` / `{{fileContent "p"}}` / `{{skillContent "id"}}`）。**不要**写 `{{storage}}` 期望它返回什么——无参时抛错并渲染为空串。
- `isTruthyFlag` 是**全局纯函数 helper**（注册在 Handlebars 全局，非按 run 注入；见 §4.5）。没有 context 兜底：必须通过 helper 语法调用（`{{#if (isTruthyFlag x)}}` / `{{#if (isTruthyFlag (storage "k"))}}`）。`{{#if isTruthyFlag}}`（无括号）走路径查找，**不会**调用 helper。

### 4.1 `history` 的三种 scope

| 调用                             | 内容                                                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------- |
| `{{{history}}}`                  | **当前 agent** 的历史（受 `settings.history` 约束：root 全量，子 agent 默认空）        |
| `{{{history "root"}}}`           | **根会话完整历史**（不受 `settings.history` 约束；排除本轮 user / assistant 占位消息） |
| `{{{history "<sub-agent-id>"}}}` | 指定**子 agent 在当前根 run 内的内存快照**                                             |

`<sub-agent-id>` = **`compiled.id`** = 相对 `rootBase` 的路径去 `.md`。例如入口 `pac/index.md`，子文件 `pac/agents/critic.md` 的 id 是 `agents/critic`（**不是** `name`，不是 `alias`）。

`"root"` 是保留 key；若某子 agent 的 id 恰为 `root`，`{{history "root"}}` 永远指向根会话。

返回是 `ModelMessage[]`（`{ role, content }`），典型用法：

```hbs
{{#each (history "agents/critic")}}
  -
  {{role}}:
  {{content}}
{{/each}}
```

**注意**：`history` / `fullHistory` 的**带参形式**必须用 helper 语法 + subexpression 括号（见 §5.2）；**无参形式**走路径访问也可以（因为预计算进了 context）。

### 4.2 `fullHistory`：带 trace 的 transcript 化历史

`fullHistory` 与 `history` 的返回值类型相同（`ModelMessage[]`），但**内容**不同：

- user 消息保持原样（`content` = 用户原文）；
- assistant 消息的 `content` 被替换为**单条消息的完整 transcript**，包含：
  - 消息头部（Session ID / Message ID / Role / Timestamp / Agent 等）；
  - Time-ordered trace 树：thought（reasoning）、tool 调用（参数 / 结果）、子 agent 轨迹、output；
  - 最终消息正文。

transcript 格式与客户端"AI MESSAGE TRANSCRIPT"完全一致，因此 LLM 可直接阅读思考链路与工具调用。

**作用域**（与 `history` 略微不同）：

| 调用                       | 内容                                                                |
| -------------------------- | ------------------------------------------------------------------- |
| `{{{fullHistory}}}`        | 从 PrjDB 读全量会话历史（带 trace）；排除本轮 user / assistant 占位 |
| `{{{fullHistory "root"}}}` | 目前与上一行**等价**；保留接口以便未来扩展                          |

**关键约束**：

- 只从 **PrjDB** 读——必须启用持久化（`persist: true`，默认开启）；`persist: false` 时返回空数组。
- **不截断**：语义上是"全量"，不受 `history` front matter 字段影响。
- **token 消耗显著更大**（每条 assistant 都被完整转录）；仅在需要 LLM 审查/反思历史中的推理路径与工具调用时使用，避免作为常规上下文注入。

推荐场景：

- **反思 agent**：让 LLM 读取"上一次 run 的完整过程"，从中找出推理漏洞或未处理的任务；
- **审核 agent**：对已有回答的事实核查，需要看到工具调用的原始结果；
- **对话式调试**：需要看到子 agent 调用了哪些子 agent / 工具。

示例：

```hbs
# 上一轮执行轨迹（供你审查）

{{#each (fullHistory)}}{{#if @index}}---{{/if}}
  {{role}}:
  {{content}}
{{/each}}
```

### 4.3 `fileContent` 路径前缀

| 前缀                  | 落点                                                      |
| --------------------- | --------------------------------------------------------- |
| `"$xxx"`              | 相对**当前 agent 源文件目录**（可 `..` 上溯，不出项目根） |
| `"#xxx"`              | 相对 **PAC 根**（不允许越 PAC 根）                        |
| 无前缀                | 相对**项目根**（不允许 `..` 逃逸项目根）                  |
| `"/xxx"` / `"C:\xxx"` | 系统绝对路径                                              |

- 参数**必须是加引号的字符串字面量**：`{{{fileContent "$style.md"}}}`。写成 `{{{fileContent style}}}` 会把 `style` 当作变量名查找。
- 推荐把长样例、风格指南、法规条款放外部文件，用 `fileContent` 注入；这样文件本身可复用、可独立编辑。

### 4.4 `skillContent`：把 Skill 正文直接注入提示词

Skill 是 Markdown 文件（通常包含任务步骤、约束、示例）。有两条使用路径：

| 路径                               | 场景                           | 时机                                                                 |
| ---------------------------------- | ------------------------------ | -------------------------------------------------------------------- |
| `skills: [xxx]`（front matter）    | LLM 按需决定是否加载某个 Skill | 编译期注入 `load_locskill` 工具；运行期由 LLM 调工具加载             |
| `{{skillContent "xxx"}}`（helper） | 编译期就确定必读的 Skill       | **直接注入**到 system / user 模板中，LLM 立刻可见，**无 round-trip** |

**语法**：

```hbs
{{{skillContent "skill-id"}}}
# 注入「名称 + 描述 + 正文」
{{{skillContent "skill-id" "extension-path"}}}
# 注入 Skill 目录下扩展文件的 Markdown 内容
```

**id 格式**：带 / 不带 `skill:` 前缀均可（内部会做双向回退），例如 `{{{skillContent "output-format"}}}` 与 `{{{skillContent "skill:output-format"}}}` 等价。**推荐**文档统一写带 `skill:` 前缀，便于与普通文本区分。

**返回值**：

- 无第二参数：`# <name>\n\n<description>\n\n<正文>`；
- 有第二参数：该扩展文件（相对 Skill 目录）的 Markdown 内容。

**失败处理**：找不到 Skill / 扩展文件时，错误信息会以 `[skillContent 错误: ...]` 的形式**替换该处**，不中断模板渲染。也就是说误写了不存在的 id 不会让整个 run 崩溃，但 LLM 会看到错误标记——请在交付前核对 id。

**与 `skills:` + `load_locskill` 的辨识**：

- `{{skillContent}}` = 静态注入，**无 round-trip**，稳定的提示词前缀（对 provider cache 友好）；
- `load_locskill` = 运行期工具调用，额外一轮 LLM round-trip；
- 若某 Skill 几乎总是被这个 agent 使用，用 `{{skillContent}}`；若只是偶发使用，用 `skills:`；
- **两者可以共存**：`skills:` 提供可选项，`{{skillContent}}` 强制注入必读内容。

**示例**：

```hbs
# 必读规范（编译期注入）

{{{skillContent "skill:report-format"}}}

# 可选的其他 Skill（按需加载） 如需处理参考文献格式，可用 `load_locskill` 加载 `skill:citation-style`。
```

### 4.5 `isTruthyFlag`：严格布尔归一化

用于把"值可能是 boolean / 数字 / 字符串"的输入归一化为严格布尔。**典型场景：判断 `storage` 中持久化的开关。**

`storage` 写入的布尔常以字符串 `"true"` / `"false"` 落盘。`{{#if (storage "flag")}}` 会把 `"false"` 判为 truthy（非空字符串），从而误判为"功能开启"。改用 `isTruthyFlag` 归一化：

```hbs
{{#if (isTruthyFlag (storage "feature_flag"))}}
  ...功能开启分支...
{{else}}
  ...功能关闭分支...
{{/if}}
```

**归一化规则**（按优先级）：

1. `boolean` → 原样返回；
2. `number` → `值 !== 0`（`0` 为 false，其余为 true）；
3. `string` → 去首尾空白 + 忽略大小写：
   - `"true"` / `"yes"` → `true`（优先匹配）；
   - `"false"` / `"no"` → `false`；
   - 其他非空字符串 → `true`（遵循 JS「非空字符串为 truthy」的默认）；
   - 空字符串 → `false`；
4. `null` / `undefined` → `false`；
5. `object` / `array` / `function` → `true`（JS 默认 truthiness）。

**判断"真假" vs 判断"是否提供"**：

- 判断"开关是否开启"（如 `storage` 里持久化的 `enable_xxx`）→ 用 `isTruthyFlag`；
- 判断"字段是否有值 / 是否提供"（如 `inputs.draft` 是否传了草稿）→ 用 `{{#if inputs.draft}}`（JS truthiness 即可，"空字符串"和"未提供"都视为无值）。

**不要**：

- ❌ `{{#if (storage "flag")}}` —— 字符串 `"false"` 会误判为真；
- ❌ `{{#compare (storage "flag") "true"}}` / 字符串比较 —— 大小写 / 空白差异会漏判；
- ❌ `{{#if storage.flag}}` —— `storage` 是 helper，不是 context 对象，路径访问拿不到值；
- ✅ `{{#if (isTruthyFlag (storage "flag"))}}`。

**返回值也可直接输出**（调试用）：`{{isTruthyFlag x}}` 输出 `"true"` / `"false"`。

---

## 5. Helper 与访问语法（**重要**）

### 5.1 转义

编译期统一 `noEscape: true`，`{{x}}` 与 `{{{x}}}` **完全等价**。官方推荐三重大括号表达原始输出意图，但二重也安全。

### 5.2 Subexpression 括号

**helper 作为另一个 helper 的参数必须加括号**（这一条与是否为无参 helper 无关）：

```hbs
{{#if (history)}} ... {{/if}}
{{#each (history)}} ... {{/each}}
{{#each (history "agents/critic")}} ... {{/each}}
{{#each (fullHistory)}} ... {{/each}}
{{#if (isTruthyFlag (storage "feature_flag"))}} ... {{/if}}
```

- 路径访问（如 `{{#if inputs.draft}}`、`{{#each inputs.issues}}`）不调用 helper，**不需要**括号。
- `{{#if history}}` 也能工作，是因为 `history` 在 context 里有预计算值，走的是路径查找而非 helper 调用。但为了意图清晰，仍然推荐 `{{#if (history)}}`（显式 subexpression）。
- `{{#if storage "x"}}` 是**非法**语法（`#if` 只接受一个条件参数，其余会被静默丢弃）——必须写 `{{#if (storage "x")}}`。
- **布尔语义**：`{{#if (storage "flag")}}` 不区分字符串 `"false"` 与 `false`——非空字符串 `"false"` 会被判为 truthy。需要真假判定时，请写成 `{{#if (isTruthyFlag (storage "flag"))}}`（见 §4.5）。

### 5.3 路径 vs helper 调用

- `{{inputs.foo}}` —— `inputs` 是对象，`foo` 是其字段。**走 context 路径**。
- `{{#each inputs}}{{@key}}={{this}}{{/each}}` —— 迭代对象字段。
- 路径访问**不会调用 helper**。若某个值只以 helper 形式提供（`storage` / `fileContent` / `skillContent` / `isTruthyFlag`），必须显式调用：
  - 独立输出：`{{{storage "key"}}}`、`{{isTruthyFlag x}}`
  - 作为另一 helper 的参数：`{{#if (storage "key")}}`、`{{#if (isTruthyFlag (storage "k"))}}`
  - **错误**：~~`{{(storage "key")}}`~~（subexpression 只在 helper 参数位置才合法，不能单独作为输出）。

---

## 6. 用户消息模板：默认不写

**最高优先级原则：非必要不写 `userTemplate` / `userTemplatePath`。** 下面把"什么时候真的必要"讲清楚，因为网上常见的"动态内容不要放 system prompt"的笼统说法会误导这里。

### 6.1 默认行为（无 userTemplate）

| 场景                        | 用户消息内容                                           |
| --------------------------- | ------------------------------------------------------ |
| 子 agent（父传入 `inputs`） | `JSON.stringify(inputs, null, 2)` —— 结构化字段的 JSON |
| 根 agent（用户原始录入）    | `ctx.cmd.body` —— 用户输入原文                         |

无论 `useTemplate` 是 `false` 还是 `true`，**默认行为一致**（内部把输入原样放进 user 消息）。这是最常用、最省事、对绝大多数任务是正确选择的路径。

### 6.2 动态内容应该放 system prompt 还是 user message

**核心事实**：**一次 agent 调用内，system prompt 与 user message 都只渲染一次**（同一个 `renderPrompts` 调用），之后整个多步工具循环里保持不变。所以"系统提示词会带来 prompt cache 命中"这件事，与"提示词里有没有动态内容"**无关**——关键在于**跨调用**的稳定性。

分三种场景：

| 场景                                                                   | 建议                                                                                                                     | 理由                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **根 agent**（每次 run 独立调用，不与别的调用共享缓存）                | 动态内容**放 system prompt**，`{{inputs.x}}` / `{{storage "k"}}` / `{{fileContent ...}}` / `{{skillContent ...}}` 都可以 | 单次 run 内 system prompt 恒定；本次 run 的多步工具循环都能命中"本次 run 内"的缓存前缀。跨 run 命中与否不重要——本次 run 已经用完了。                                                                                       |
| **sub agent 只被调用一次**（父 run 内最多一次）                        | 同上，动态内容**放 system prompt**，不需要 userTemplate                                                                  | 与根 agent 类似：本次调用只用一次，本次内 system prompt 恒定，缓存有效。                                                                                                                                                   |
| **sub agent 被反复多次调用**（父 run 内 2 次以上）**且有内容每次变化** | **仅把每次变化的部分下移到 user message**，其余保持 system prompt                                                        | 每次调用都是独立渲染 + 独立 provider 请求。若 system prompt 含 `{{inputs.topic}}` 而 topic 每次都不同，system prompt 每次都变 → 跨调用的缓存全部失效。把变的部分移到 user message 后，system prompt 变成常量，缓存可命中。 |

**判断单个 `{{XXX}}` 该放哪**：问自己——"这个 agent 在同一父 run 内多次被调用时，`XXX` 的值每次都一样吗？"

- 一样 → 放 system prompt（保持缓存命中）。
- 不一样 → 若此 agent 会被反复调用，把它放到 user message（userTemplate）；若只调用一次，仍可放 system prompt。

**注意，即便是"反复调用的 sub agent"，也有一些内容适合留在 system prompt**：

- 稳定的 role / 方法 / 约束 / Few-shot；
- 稳定的 `{{storage "user_profile"}}`（用户偏好通常不变）；
- 稳定的 `{{{fileContent "$style.md"}}}`（风格指南文件很少变）；
- 稳定的 `{{{skillContent "skill:report-format"}}}`（必读 Skill 正文，编译期固定）。

只有 `{{inputs.*}}` 这类**必然每次不同**的内容，才是"下移到 user message"的首要候选。

### 6.3 System prompt vs user message 的分工（认知澄清）

|               | System prompt                                        | User message                          |
| ------------- | ---------------------------------------------------- | ------------------------------------- |
| 内容          | 角色、方法、约束、Few-shot、**跨调用稳定的动态内容** | 本次调用的具体任务 / 数据             |
| 稳定性        | 稳定（跨调用尽量一致）                               | 每次调用按设计可能不同（inputs 不同） |
| Provider 缓存 | 跨调用可命中（前提：内容一致）                       | 跨调用通常不命中（每次都新）          |

> "系统提示词在运行期不变、用户消息每次变化"是**设计惯例**，不是机制约束——两者机制上都能读 `inputs` / `storage` / `fileContent` / `skillContent`。**不要为了抽象正确而过早写 userTemplate**；只有当 §6.2 的第三种场景被触发时，才真的需要。

### 6.4 何时才真的需要自定义 userTemplate

（覆盖 §6.2 第三场景，以及少量"用户消息本身需要额外加工"的场景）

1. **反复调用的 sub agent**：把每次变化的 inputs 下移到 user message。
2. **自然语言包装**：user message 不是裸 JSON，而是"请就以下主题写作：{{inputs.topic}}"。
3. **按 inputs 分支**：`{{#if inputs.draft}}修订模式{{else}}初稿模式{{/if}}`。
4. **字段映射 / 裁剪**：父传 20 个字段，user message 只保留必要的 3 个供 LLM 专注。

反例（不需要自定义）：

- "我就是想把 inputs 传给 LLM" —— 默认就已经做了。
- "我需要在提示词里引用 inputs 的某个字段" —— 用 system prompt 里的 `{{inputs.foo}}` 即可，无需改 user message。
- "我想把动态内容放 user prompt 享受缓存" —— 单次调用的 agent 放 system prompt 一样有本次 run 内的缓存；不要为了这个虚构的理由写 userTemplate。

### 6.5 userTemplatePath 与 setDefault

- `userTemplatePath` 指向的外部文件，**front matter 只允许 `setDefault`**（其它字段忽略）。其中键会合并到本 agent 的 `ownDefaults`；主 agent 自己的 `setDefault` **优先**。
- `userTemplate` 与 `userTemplatePath` **不可同时声明**。
- 外部文件读取失败、或正文为空 → 自动降级为默认透传行为（`userTemplateSource` 变为 `"default"`）。

---

## 7. 多 Agent 组合与工具引用（`tools` 字段）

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

### 7.1 其它工具类型

| type        | 形状                                                | 用途                                                                                                                                                                    |
| ----------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `builtin`   | `{ id: string, alias?: string }`                    | 引用全局工具库。匹配优先级：全局 id → 唯一 llmName → 唯一原始 name → 唯一 `mcp:<name>` 简写 → **`mcp:<serverId>:*` / `mcpq:<serverId>:<regex>` MCP 批量**（见下方小节） |
| `search`    | `{ query: string, limit?: number }`                 | 编译期在全局工具库按语义检索（默认 `limit: 5`），命中全部挂载                                                                                                           |
| `mcp_local` | `{ transport, include?: string[], alias?: string }` | 本 agent 专属 MCP。编译期探测元数据（3 秒超时），运行期再连接；`include` 未指定时挂载全部工具                                                                           |

```yaml
# transport 三种
transport: { type: stdio, command: "node", args: [...], env: {...}, cwd: "..." }
transport: { type: http,  url: "https://...", headers: {...} }
transport: { type: sse,   url: "https://...", headers: {...} }
```

#### MCP 批量引用（`builtin` 扩展语法）

当一个 MCP server 提供大量工具时，逐个写 `builtin` 条目非常冗长。`builtin.id` 内部支持以下**批量语法**（仅当字符串命中语法形态时才走批量路径；未命中则回落到既有单 id 逻辑）：

| 语法                      | 语义                                                | 示例                         |
| ------------------------- | --------------------------------------------------- | ---------------------------- |
| `mcp:<serverId>:*`        | 该 server 下**全部**工具                            | `mcp:brave:*`                |
| `mcpq:<serverId>:<regex>` | 该 server 下 **`name` 匹配 `<regex>`** 的工具       | `mcpq:files:^(read\|write)_` |
| `mcp:*:*`                 | **全部 MCP server** 的全部工具（调试 / 全量暴露）   | `mcp:*:*`                    |
| `mcpq:*:<regex>`          | **全部 MCP server** 中 `name` 匹配 `<regex>` 的工具 | `mcpq:*:^search`             |

**与既有 `mcp:<name>` 简写的区别**（必须分清，否则会挂载到错误的集合）：

| 字符串          | 段数 | 解析                                                                         |
| --------------- | ---- | ---------------------------------------------------------------------------- |
| `mcp:brave`     | 2    | **单个工具 name 简写**（brave server 的 brave 工具，天知道会不会撞名，慎用） |
| `mcp:brave:*`   | 3    | `brave` server **全部**工具                                                  |
| `mcp:*:*`       | 3    | **跨 server** 全部工具                                                       |
| `mcpq:brave:^s` | 3    | `brave` server 下 name 匹配 `/^s/` 的工具                                    |

**`<regex>` 规则**（务必注意）：

- 使用 `new RegExp(pattern)`，**无 flags**；要忽略大小写只能写 `[Ss]earch` 这类字符类；
- `pattern` 直接原样拼接进 `new RegExp`，不需要也不应该加 `/.../`：
  - ✅ `mcpq:files:^read_`
  - ❌ `mcpq:files:/^read_/`（把 `/` 当正则内容的一部分，几乎必然匹配失败）
- 非法正则（例如 `mcpq:x:(`）会在编译期告警并**回落到既有单 id 解析**（大概率得到 notfound，请修好语法）。

**匹配的是 `tool_table.name`（MCP 原始函数名），不是 `llmName`**：`llmName` 是 tooldb 在跨 server 重名时自动加前缀后的调用名（`<serverId>_<name>`）。批量语法永远匹配原始名。

**`alias` 语义**（与既有 `builtin` 分支一致）：

- 批量命中 1 个 → 直接用 `alias` 作为 tool key；
- 批量命中 ≥ 2 个 → 每个工具 key 为 `${alias}_${llmName}`（未传 `alias` 则为 `${llmName}`）；
- 若最终 key 冲突，自动 `_2` / `_3` 后缀。

**失败兜底（重要）**：

- **`builtin:<id>` 未命中** → `throwNotfound`，编译期工具加载失败 → **toast 警告 + 该工具跳过**；
- **`mcp:<serverId>:*` / `mcpq:...` 未命中 / LanceDB 未就绪 / 全部 `getToolMeta` 返回 null** → **静默跳过**（返回空 map，不抛错）——只写一条 `Logger.warn`，**没有 toast**。

因此若写完批量引用后 agent 行为异常（"工具明明该有却调不到"），第一反应应该是查 `Logger.warn` 里是否有 `未找到匹配的 MCP 工具` / `批量加载 MCP 工具失败`，并**核对 `serverId` 拼写**。这是本方案刻意的取舍：批量引用语义为"可选集合"，不应因为暂时没有对应工具就让整份 agent 定义失效。

**最佳实践建议**：

- **推荐批量**：server 工具数量 ≤ 20 时用 `mcp:<serverId>:*` 一次性挂载；省去逐个列举、也避免未来 MCP 更新工具集后 agent 定义需要跟进。
- **推荐 `mcpq` 精选**：server 工具数量很大（> 30）时，全挂会让 `{{tool}}` 生成的工具目录膨胀、增大 LLM 选择负担，反而降低表现——建议用正则筛出强相关子集，或拆成多个子 agent、每个只挂 5–10 个工具。
- **`mcp:*:*` 只用于调试**：跨 server 全量在开发期用来快速接通任意 MCP 很方便，但**不要**留在交付的 agent 定义里——`{{tool}}` 会膨胀到难以阅读，且 LLM 很容易乱选工具。
- **`mcp_local` 不走这些语法**：局部 MCP 用 `include`（省略 = 全部，数组 = 精确列表）。不要混用——`mcp:<serverId>:*` 只对**全局工具库形态的 MCP**（tooldb 归档、`ToolTable` 可查的）生效。
- **`mcpq` 正则尽量短**：只匹配关键前缀（如 `^search`），不要试图用正则精确描述完整工具名——MCP 工具名可能随 server 升级变化，正则过紧容易漏。

**混合示例**：

```yaml
tools:
  - type: builtin
    id: "mcp:files:*" # files server 全部工具
  - type: builtin
    id: "mcpq:brave:^search" # brave server 下 search* 工具
    alias: brave # 多命中时 key 为 brave_<llmName>
  - type: builtin
    id: "builtin::web-fetch" # 单工具，不走批量
  - type: agent
    path: "agents/critic.md" # 子 agent
```

### 7.2 技能 / 知识库自动注入

`skills` / `knowledgeBases` 里有效 id ≥ 1 时，编译期自动注入固定名字的工具，**不需要在 `tools` 里重复声明**：

| 字段             | 自动注入的工具  | 参数                                               |
| ---------------- | --------------- | -------------------------------------------------- |
| `skills`         | `load_locskill` | `{ id: 枚举可用技能 id, path?: 扩展文件相对路径 }` |
| `knowledgeBases` | `query_lockc`   | `{ query, id?, limit? }`                           |

> `load_locskill` 是"运行期按需加载"。如果某个 Skill **总是**被这个 agent 使用，改用 `{{skillContent "skill-id"}}`（§4.4）直接注入，可以省一次工具 round-trip。

### 7.3 `run_agent` 与 `return_full_trace`

父 agent 通过内置的 `run_agent` 工具运行子 agent（`{ path, user_message, files?, return_full_trace? }`）。`run_agent` 默认返回子 agent 的**最终文本**；当 `return_full_trace: true` 时，返回子 agent 本次运行的**完整 transcript**（思考、工具调用、子 agent 轨迹，格式同 §4.2 的 `fullHistory`）。

- 该选项与持久化正交：`persist: false` 时仍可在内存中拦截 report 事件组装 transcript；
- 返回值体积显著增大，仅供确实需要审查推理过程时开启；
- 若 `run_agent` 本身处于某个 tool 的 trace 树中，transcript 会与客户端看到的过程**一致**（不会因为 report 转发路径不同而失真）。

---

## 8. 模板的核心价值：把静态可预取内容一次性注入

`storage` / `fileContent` / `skillContent` / `history` / `fullHistory` 等 helper 在**每次 agent 调用开始时**求值，把内容一次性写入 system prompt 或 user message。相比"运行期再通过工具调用读取"：

| 需求                    | 模板方式                                | 运行期方式                 |
| ----------------------- | --------------------------------------- | -------------------------- |
| 注入风格指南 / 长样例   | `{{{fileContent "$style.md"}}}`         | 让 LLM 调 `read_file`      |
| 注入用户偏好 / 配置     | `{{{storage "user_profile" "默认值"}}}` | 让 LLM 调 storage 查询工具 |
| 注入必读 Skill 正文     | `{{{skillContent "skill:xxx"}}}`        | 让 LLM 调 `load_locskill`  |
| 参照子 agent 上一轮轨迹 | `{{{history "agents/critic"}}}`         | 让父再 invoke 一次子 agent |
| 反思：带 trace 的全历史 | `{{{fullHistory}}}`                     | 让 LLM 逐条调 `get_trace`  |
| 默认值                  | `setDefault` + `storage` fallback       | LLM 自行推理"若无值则 X"   |

**收益**：省 token（无 tool round-trip）、省 step（`maxSteps` 留给真正需要外部世界的工具）、降 LLM 认知负担（信息已在 prompt 里）。

**编写原则**：静态可预取 → 用 helper 注入；动态需要外部交互 → 留给运行期工具。`fullHistory` 例外——token 消耗大，只在反思/审查场景使用。

**动态内容的摆放原则**：见 §6.2。**默认放 system prompt**（单次 run 内不变、缓存有效）；只有在"sub agent 被反复调用 && 内容每次变化"时才下移到 user message。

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
  {{#each ( inputs.issues )}}- {{this}}
  {{/each}}

# 推理流程

1. 判断模式：`draft` 非空 → 修订；否则 → 初稿。
2. 修订：逐条处理 `issues`；不动其它部分；不新增未在 `findings` 中的事实。
3. 初稿：按"摘要 / 主要发现 / 分析 / 结论 / 参考资料"组织。

# 输出格式

`draft` 返回完整 markdown；无开场白、不用代码块整体包裹。

> **强制约束：标题即正文起点，不夹带任何元评论。**
```

**注意**：

- 没声明 `userTemplate`——默认即把 `inputs` 传给 LLM，足够。
- 用了 `history: 0`（无状态 worker）。
- 用了 `{{{fileContent "#style.md"}}}`（相对 PAC 根）。
- `{{inputs.xxx}}` 是路径访问，无需括号。
- `{{#each ( inputs.issues )}}` 是 `#each` 的 subexpression 参数，**需要**括号。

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

**注意**：

- 根 agent **不写** `inputs` / `outputs`（会运行时被忽略）。
- `useTemplate: true` 但没写任何 helper，是安全的（声明意图是"后续升级模板时不用改"）。
- `history: -1`（多轮对话保留全量历史）。
- `writer` 被同一父 run 反复调用（≤ 2 轮修订）——如果 `writer` 的 system prompt 里有 `{{inputs.findings}}` 这类每次可能不同的内容，考虑把变动部分放到 `writer` 自己的 userTemplate（§6.2 第三场景）。这是**主动判断**，不是必须。

### 9.3 反思 agent（启用 fullHistory）

```markdown
---
name: reflection-reviewer
description: 审查上一次 run 的执行轨迹，指出未处理的任务与推理漏洞
useTemplate: true
history: 0
maxSteps: 3
---

# 角色

你是一位严格的审查者。

# 上一次执行的完整轨迹（含思考 / 工具调用）

{{#each (fullHistory)}}

## 轮次 {{@index}}（{{role}}）

{{content}}

{{/each}}

# 任务

1. 阅读上面每一次 run 的思考与工具调用；
2. 判断是否有未完成的任务、未经核实的断言；
3. 输出 ≤ 8 条简洁的改进建议。
```

**注意**：

- `fullHistory` 从 PrjDB 读全量历史——需要 `persist: true`（默认）。
- token 消耗大，`maxSteps` 通常不需要很大。
- 与 `{{history}}` 使用**同一个 subexpression 括号规则**：`{{#each (fullHistory)}}`。
- 这里 `history: 0` 是对的：`{{fullHistory}}` 不受 `settings.history` 影响（不截断），显式关闭普通 `{{history}}` 避免重复加载。

### 9.4 预装载 Skill 的骨架

```markdown
---
name: report-writer
description: 按公司规范撰写技术报告；返回 markdown 正文
useTemplate: true
history: 0
maxSteps: 5
skills:
  - skill:citation-style # 运行期按需加载（不一定每次都用）
inputs:
  type: object
  properties:
    topic: { type: string, description: 主题 }
    findings: { type: string, description: 研究要点 }
  required: [topic, findings]
---

# 角色

你是技术报告撰写人。

# 必读规范（编译期注入，无 round-trip）

{{{skillContent "skill:report-format"}}}

# 上下文

- 现有报告样例：{{{fileContent "#examples/sample-report.md"}}}
- 主题：{{{inputs.topic}}}
- 研究要点：{{{inputs.findings}}}

# 输出格式

严格按 `report-format` 的结构输出 markdown。

# 如需引用文献

用 `load_locskill` 加载 `skill:citation-style` 获取引用规范。
```

**注意**：

- `skills: [skill:citation-style]` 注入 `load_locskill`，LLM 可选调用；
- `{{skillContent "skill:report-format"}}` 直接注入正文，LLM 立刻可见；
- 两者互补，不冲突；
- `{{{fileContent "#examples/sample-report.md"}}}` 用 `#` 前缀相对 PAC 根；
- `{{inputs.topic}}` / `{{inputs.findings}}` 每次不同——如果这个 agent 会被反复多次调用，考虑把这些字段通过 userTemplate 传入（§6.2）；单次调用则放 system 即可。

### 9.5 MCP 工具批量接入

MCP server 往往一次提供许多工具。数量不多（≤ 20）时，用 `mcp:<serverId>:*` 一次性接入；数量很大时，用 `mcpq` 正则挑选；数量巨大且没有明确的挑选标准时，应拆成多个子 agent，每个只挂 5–10 个工具。

```markdown
---
name: 本地文件助手
description: 借助 files 与 search MCP 工具完成本地文件的读取、编辑与全文检索
useTemplate: true
maxSteps: 12
history: 0
tools:
  - type: builtin
    id: "mcp:files:*" # files server 全部工具：read/write/list/...
  - type: builtin
    id: "mcpq:search:^search" # search server 下 search* 工具
    alias: srch # 多命中时 key 为 srch_<llmName>
---

# 角色

你是本地文件与全文检索助手。工具由 MCP server `files` 与 `search` 提供。

# 工作流

1. 需要读内容 → 用 `files` 系列的读取工具；
2. 需要写入 / 覆盖 → 用 `files` 系列的写入工具；
3. 需要跨文件查询 → 用 `srch_*` 系列检索工具；
4. 拿到结果后**不要**复述原文，只给出定位结论与下一步建议。

# 输出格式

直接输出结论；引用具体路径时使用代码格式，如 `src/main/index.ts`。
```

**注意**：

- `mcp:files:*` 是"全量"——若 files server 未来新增工具，本 agent 无需改动定义即可获得，但也意味**将来可能被"误挂"无关工具**。若不希望这样，改用 `mcpq:files:<regex>` 精确挑选。
- `mcpq:search:^search` 匹配的是**原始函数名**，正则无 flags。若原函数名不是 `search*` 前缀（比如 `navigate_web`），此条会命中 0 个工具 —— 现象是**静默跳过**、agent 没有 `srch_*` 工具可用。此时查 `Logger.warn` 里的 `未找到匹配的 MCP 工具` 并纠正正则。
- `alias: srch` 是业务语义上的可读名。若不传 `alias`，多命中时 key 会是 `<llmName>`（如 `mcp__search__search_web`），LLM 也能用，但通常不如自定义别名清晰。
- `mcp_local` 不要用这套语法：局部 MCP 直接用 `type: mcp_local` + `include`（数组 = 精确列表，省略 = 全部）。

---

## 10. 校验清单

**模板渲染**

- [ ] body 里用了任何 `{{...}}` / `{{{...}}}`（包括纯路径访问 `{{inputs.topic}}`）→ `useTemplate: true`。
- [ ] `fileContent` / `skillContent` 的字符串参数**加引号**（`"$style.md"`、`"skill:xxx"`）。
- [ ] helper 作参数用了 subexpression 括号：`{{#each ( history "agents/critic" )}}`、`{{#each ( fullHistory )}}`、`{{#if ( storage "flag" )}}`、`{{#if ( isTruthyFlag ( storage "flag" ) )}}`。
- [ ] 判断 `storage` 里持久化的开关（尤其是 `"true"` / `"false"` 字符串）时，用了 `{{#if (isTruthyFlag (storage "flag"))}}`，而不是 `{{#if (storage "flag")}}` 或字符串比较。
- [ ] 路径访问没写成 helper 调用：写 `{{inputs.foo}}`、`{{#each inputs.issues}}`；但 `{{storage "k"}}` / `{{fileContent "p"}}` / `{{skillContent "id"}}` / `{{isTruthyFlag x}}` 必须 helper 语法。
- [ ] 没有写 `{{(storage "key")}}` / `{{(isTruthyFlag x)}}` 这种非法输出语法；作参数用 `( storage "key" )` / `( isTruthyFlag x )`（**在别的 helper 参数位置**），独立输出用 `{{{storage "key"}}}` / `{{isTruthyFlag x}}`。
- [ ] 若在模板里需要引用 `name` / `description` / `inputs` 等被保留字段，改用自定义 fm 字段（如 `displayName`），或从预置根变量 `{{inputs}}` / `{{setting}}` / `{{command}}` 取（**不要**写 `{{name}}`——被 strip 掉，渲染为空）。

**用户模板（默认不写）**

- [ ] 若声明了 `userTemplate` / `userTemplatePath`，理由充分（§6.4 的四种场景）；否则删掉，走默认透传。
- [ ] `userTemplate` 与 `userTemplatePath` 未同时声明。
- [ ] 外部 `userTemplatePath` 文件 front matter 只含 `setDefault`。
- [ ] 若该 agent 会被同一父 run 反复调用，且 system prompt 里有 `{{inputs.*}}` 这类每次不同的内容，是否已考虑把变动部分下移到 userTemplate（§6.2 第三场景）。

**`skillContent` 使用**（§4.4）

- [ ] `{{skillContent "id"}}` 的 id 是真实存在的 Skill（编译期不校验，运行期失败会以 `[skillContent 错误: ...]` 替换）。
- [ ] 建议 id 带 `skill:` 前缀（如 `"skill:report-format"`）以和普通文本区分。
- [ ] 若该 Skill 只是偶发使用，改用 `skills: [xxx]` 让 LLM 按需 `load_locskill`，避免每次 run 都注入。
- [ ] 与 `skills:` 里已列出的 skill **可以并存**（一个"编译期强制注入必读"，一个"运行期按需加载"），不冲突。

**子 agent 挂载**

- [ ] 子 agent 的 `path` 相对当前 agent 目录；`/` 开头才是相对 PAC 根。
- [ ] 需要同一父 run 内跨调用记忆的子 agent 显式写 `history: -1` 或 `N`（**默认等效 0**）。
- [ ] `{{history "<id>"}}` 中的 `<id>` = **编译 id**（相对 rootBase 的路径去 `.md`），**不是** `name` / `alias`。
- [ ] 子 agent 的 `inputs` 每个字段都有 `description`；`outputs` 是"回答要点"而非严格结构。

**MCP 批量引用**（§7.1 内小节）

- [ ] 语法形态正确：`mcp:<serverId>:*`（3 段，第二段非空，第三段是字面量 `*`）或 `mcpq:<serverId>:<regex>`（前缀 `mcpq:`，正则紧跟其后）。
- [ ] 未与 `mcp:<name>` **2 段式单工具简写**混淆：`mcp:brave` 是"名叫 brave 的单个工具"；`mcp:brave:*` 才是 brave server 全量。
- [ ] `mcpq` 的 `<regex>` **不加 `/.../`**，且不使用 inline flags（如 `(?i)`）——JS `new RegExp` 不支持；需要忽略大小写时用 `[Ss]earch` 这类字符类。
- [ ] `mcpq` 的 pattern 匹配**原始函数名**（`tool_table.name`），不是 `llmName`（后者是 tooldb 在重名时自动加前缀的调用名）。
- [ ] 批量引用**未命中 / 正则不匹配 / serverId 拼错**时不会抛错，只会**静默跳过**（`Logger.warn`，无 toast）。请在做交付前用日志确认声明正确，或同步挑一个已知会命中的 name 做交叉验证。
- [ ] server 工具数量 > 30 时，优先用 `mcpq:<serverId>:<regex>` 精选子集，避免一次挂载过多工具导致 `{{tool}}` 目录膨胀、LLM 选择成本上升。
- [ ] 未在交付的 agent 里保留 `mcp:*:*`（跨 server 全量）：开发时的快捷手段，正式交付应删除或替换为具体 server / 正则。
- [ ] `mcp_local`（局部 MCP）**不使用**这套语法——批量 / 精选都通过其自身的 `include` 字段表达（省略 = 全部，数组 = 精确名列表）。

**上下文引用策略**

- [ ] 静态可预取内容（风格、偏好、Skill 正文、历史、存储）已用 helper 注入，未留给运行期工具。
- [ ] `fullHistory` 仅在**反思 / 审查**等需要看到推理与工具调用链路的场景使用；不要作为常规上下文注入（token 消耗大），并注意其依赖 `persist: true`。
- [ ] `skills` / `knowledgeBases` 已注入的 `load_locskill` / `query_lockc` **未**在 `tools` 里重复声明。

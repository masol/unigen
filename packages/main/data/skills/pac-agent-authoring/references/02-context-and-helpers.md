# 渲染 Context 与 Handlebars Helper（§3–§5）

> 本文对应原始说明书 §3「渲染 Context」、§4「Handlebars Helper 完整清单」、§5「Helper 与访问语法」，内容原文保留。
>
> 导航：[返回 SKILL.md](../SKILL.md) · [§1–§2 文件格式与字段](01-file-format-and-frontmatter.md) · [§6 用户模板](03-user-template.md) · [§7 工具与多 agent](04-tools-and-agents.md) · [§8 模板价值](05-template-value.md) · [§9 骨架示例](06-examples.md) · [§10 校验清单](07-validation-checklist.md)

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

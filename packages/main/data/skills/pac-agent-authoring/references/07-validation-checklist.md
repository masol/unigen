# 校验清单（§10）

> 本文对应原始说明书 §10「校验清单」，内容原文保留。交付或审查前必须逐条执行本清单。
>
> 导航：[返回 SKILL.md](../SKILL.md) · [§1–§2 文件格式与字段](01-file-format-and-frontmatter.md) · [§3–§5 context 与 helper](02-context-and-helpers.md) · [§6 用户模板](03-user-template.md) · [§7 工具与多 agent](04-tools-and-agents.md) · [§8 模板价值](05-template-value.md) · [§9 骨架示例](06-examples.md)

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

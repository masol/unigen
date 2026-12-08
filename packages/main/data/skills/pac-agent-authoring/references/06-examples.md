# 骨架示例（§9）

> 本文对应原始说明书 §9「骨架示例」，内容原文保留（子 agent / 根 agent / 反思 / 预装载 Skill / MCP 批量接入 共五套示例）。
>
> 导航：[返回 SKILL.md](../SKILL.md) · [§1–§2 文件格式与字段](01-file-format-and-frontmatter.md) · [§3–§5 context 与 helper](02-context-and-helpers.md) · [§6 用户模板](03-user-template.md) · [§7 工具与多 agent](04-tools-and-agents.md) · [§8 模板价值](05-template-value.md) · [§10 校验清单](07-validation-checklist.md)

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

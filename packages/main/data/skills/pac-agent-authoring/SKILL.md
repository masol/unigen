---
name: pac-agent-authoring
description: 在创建、编写、修改或审查 PAC（Prompt-as-Code）agent 定义文件（.md）时使用。覆盖 front matter 字段（name、description、inputs/outputs、tools、skills、knowledgeBases、useTemplate、history、maxSteps 等）、Handlebars 系统提示词与用户模板、storage/fileContent/skillContent/history/fullHistory/input/tool/setting/isTruthyFlag helper、子 agent 挂载、MCP 批量工具引用、模板渲染规则与校验清单。当用户提到 PAC agent、agent 定义、子 agent、useTemplate、fileContent、skillContent、history/fullHistory helper、isTruthyFlag、MCP 批量引用，或要求按 PAC 说明书生成/检查 .md agent 时加载。
---

# PAC 定义文件说明书

PAC（Prompt-as-Code）用**一个 `.md` 文件定义一个 agent**。本说明书只描述：**文件格式、字段语义、以及正文可用的 Handlebars 能力与语法**。不涉及业务提示词写法、多 agent 拓扑决策——那些是使用者的工作。

## 使用流程

1. **判断任务类型**：新建 / 修改 / 审查 PAC agent 定义文件（`.md`）。
2. **按下方章节地图按需加载**参考文件；不要一次性全部读取。
3. **生成或修改**定义文件，始终遵守下方「最高优先级规则」。
4. **交付或审查前必须逐条执行** `references/07-validation-checklist.md` 的完整校验清单；未通过项先修正再交付。

## 章节地图

| 主题 | 原始章节 | 参考文件 |
| ---- | -------- | -------- |
| 文件构成、front matter 全部字段与默认值、`history` 语义 | §1、§2 | `references/01-file-format-and-frontmatter.md` |
| 渲染 context、保留字段、全部 helper（含 `history` / `fullHistory` / `fileContent` / `skillContent` / `isTruthyFlag`）、helper 与访问语法 | §3、§4、§5 | `references/02-context-and-helpers.md` |
| 用户消息模板（默认不写）、动态内容放置决策、system vs user 分工 | §6 | `references/03-user-template.md` |
| `tools` 字段、子 agent 挂载、其它工具类型、MCP 批量引用、技能/知识库自动注入、`run_agent` | §7 | `references/04-tools-and-agents.md` |
| 模板的核心价值：静态可预取内容一次性注入、动态内容摆放原则 | §8 | `references/05-template-value.md` |
| 五套骨架示例（子 agent / 根 agent / 反思 / 预装载 Skill / MCP 批量接入） | §9 | `references/06-examples.md` |
| 交付前完整校验清单（模板、用户模板、skillContent、子 agent、MCP 批量、上下文策略） | §10 | `references/07-validation-checklist.md` |

> 参考文件沿用原始说明书的 §1–§10 章节编号，便于对照与交叉引用（如正文中的「§4.4」「§6.2」「§7.1 内小节」）。

## 最高优先级规则

以下规则来自原始说明书，违反会导致渲染失败、数据丢失或工具失效；工作时始终优先遵守，细节见对应参考文件。

- **`useTemplate` 是编译期唯一真相源**：body 中出现**任何** `{{...}}` / `{{{...}}}`（包括 `{{inputs.topic}}` 这种纯路径访问，不仅是 helper 调用）就必须 `useTemplate: true`。默认 `false`，此时它们会原样作为字面量送入 LLM；运行期不可覆盖。（§1、§2.4）
- **`name` 被 strip，不能用于模板引用**：若需在模板里引用 agent 名，添加自定义 front matter 字段（如 `displayName`）后引用 `{{displayName}}`，不要写 `{{name}}`（渲染为空）。（§3、§10）
- **保留字段不进入 context 根**：`inputs` / `outputs` 等保留字段被剔除是为了避免语义冲突导致的数据丢失；settings 类字段应通过 `{{setting}}` 读取归一化后的值。（§3）
- **纯 helper 必须显式调用**：`storage` / `fileContent` / `skillContent` / `isTruthyFlag` 没有 context 兜底，必须按 helper 语法使用；无参 `{{storage}}` 会抛错并渲染为空串。（§4）
- **helper 作参数必须加 subexpression 括号**：`{{#if (storage "x")}}`、`{{#each (history "agents/critic")}}`、`{{#if (isTruthyFlag (storage "flag"))}}`；禁止 `{{(storage "key")}}` 这种非法独立输出。（§5.2、§5.3）
- **持久化开关用 `isTruthyFlag` 归一化**：字符串 `"false"` 在 `{{#if}}` 中会被判为 truthy；判断真假一律写 `{{#if (isTruthyFlag (storage "flag"))}}`。（§4.5）
- **默认不写 `userTemplate` / `userTemplatePath`**：仅在 §6.4 四类场景才需要；否则走默认透传。两者不可同时声明。（§6）
- **子 agent 默认跨调用无记忆**：需要同一父 run 内多次调用共享上下文时，显式写 `history: -1` 或 `N`。（§2.5、§10）
- **`{{history "<id>"}}` 用编译 id**：`<id>` = 相对 `rootBase` 的路径去 `.md`，**不是** `name` / `alias`。（§4.1、§10）
- **`fullHistory` 仅在反思/审查场景使用**：token 消耗显著更大，且依赖 `persist: true`；不作为常规上下文注入。（§4.2、§10）
- **MCP 批量引用未命中是静默跳过**：`mcp:<serverId>:*` / `mcpq:...` 失败只写 `Logger.warn`、无 toast，交付前须核对 serverId 拼写与正则。（§7.1 内小节、§10）
- **勿重复声明自动注入的工具**：`skills` / `knowledgeBases` 已注入 `load_locskill` / `query_lockc`，不要在 `tools` 里再写一遍。（§7.2、§10）

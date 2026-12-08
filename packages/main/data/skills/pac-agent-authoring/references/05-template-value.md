# 模板的核心价值（§8）

> 本文对应原始说明书 §8「模板的核心价值：把静态可预取内容一次性注入」，内容原文保留。
>
> 导航：[返回 SKILL.md](../SKILL.md) · [§1–§2 文件格式与字段](01-file-format-and-frontmatter.md) · [§3–§5 context 与 helper](02-context-and-helpers.md) · [§6 用户模板](03-user-template.md) · [§7 工具与多 agent](04-tools-and-agents.md) · [§9 骨架示例](06-examples.md) · [§10 校验清单](07-validation-checklist.md)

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

# 用户消息模板（§6）

> 本文对应原始说明书 §6「用户消息模板：默认不写」，内容原文保留。
>
> 导航：[返回 SKILL.md](../SKILL.md) · [§1–§2 文件格式与字段](01-file-format-and-frontmatter.md) · [§3–§5 context 与 helper](02-context-and-helpers.md) · [§7 工具与多 agent](04-tools-and-agents.md) · [§8 模板价值](05-template-value.md) · [§9 骨架示例](06-examples.md) · [§10 校验清单](07-validation-checklist.md)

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

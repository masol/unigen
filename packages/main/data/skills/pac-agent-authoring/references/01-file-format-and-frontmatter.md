# 文件格式与 Front Matter 字段（§1–§2）

> 本文对应原始说明书 §1「文件构成」与 §2「Front Matter 字段表」，内容原文保留。
>
> 导航：[返回 SKILL.md](../SKILL.md) · [§3–§5 context 与 helper](02-context-and-helpers.md) · [§6 用户模板](03-user-template.md) · [§7 工具与多 agent](04-tools-and-agents.md) · [§8 模板价值](05-template-value.md) · [§9 骨架示例](06-examples.md) · [§10 校验清单](07-validation-checklist.md)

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

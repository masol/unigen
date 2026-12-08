# 多 Agent 组合与工具引用（§7）

> 本文对应原始说明书 §7「多 Agent 组合与工具引用（`tools` 字段）」，内容原文保留。
>
> 导航：[返回 SKILL.md](../SKILL.md) · [§1–§2 文件格式与字段](01-file-format-and-frontmatter.md) · [§3–§5 context 与 helper](02-context-and-helpers.md) · [§6 用户模板](03-user-template.md) · [§8 模板价值](05-template-value.md) · [§9 骨架示例](06-examples.md) · [§10 校验清单](07-validation-checklist.md)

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

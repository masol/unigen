# Chat Stream IPC Protocol — Sender Guide

本文档面向所有"向渲染进程 push `ChatStreamEvent` 事件"的服务器端代码作者。

**一句话总结：客户端以 `event.messageId` 为第一主键，把每条消息的所有 trace 节点挂载到该 message 的 trace 树。任何携带客户端未注册 `messageId` 的 trace 事件，都会被静默丢弃或打 `node not found` 警告，且 UI 完全不可见。**

---

## 1. 客户端如何消费事件

### 1.1 message 是第一主键

- `message.start` 是**唯一**能创建 assistant message 的事件；
- 之后所有 `message.delta` / `message.end` / `message.error` / `trace.*` 都通过 `event.messageId` 定位该 message；
- 找不到 message 时：
  - `message.*` 分支 → 静默 break（不 warn）；
  - `trace.start` 分支 → 静默 break（不 warn）；
  - `trace.detail.delta` 分支 → `Logger.warn("trace.detail.delta: message not found")`；
  - `trace.end` 分支 → 静默 break。

### 1.2 trace 树结构

- 每条 assistant message 维护一棵 `TraceNode[]`（顶层数组）；
- `trace.start` 按 `parentId` 决定挂载点：
  - `parentId` 缺省 → 挂到消息根；
  - `parentId` 给定 → 挂到该节点的 `children`（**仅 `kind === "agent"` 节点可作 parent**）；
  - `parentId` 找不到或非 agent → 挂到消息根并 `Logger.warn`（这是防御，不是正确路径）；
- `trace.detail.delta` / `trace.end` / `trace.update` 按 `nodeId` 定位节点，找不到即 warn/静默丢弃。

---

## 2. 发送方必须遵守的不变式

### 2.1 message 存在性

**trace.\* 事件之前，必须已经通过 `message.start` 在该 `messageId` 下注册 message。**

- 根 run：`messageId = state.messageId`，由 `startRootMessage` 发送 `message.start` 告知客户端；
- 共享子 agent run（`runSubAgent`）：沿用父 `state.messageId`，父的 `message.start` 已在客户端建立该 message；
- **独立子 agent run（`PacAgent.run()` with `runAsRoot=false`）**：
  - 没有 `message.start`，客户端 message 树中不存在该 `messageId`；
  - **必须不向 IPC 发送 trace.\*** —— 只写本地日志；
  - 现有实现见 `PacAgent.run()` 中的 `withoutTraceReport` 包装。

### 2.2 节点 id 一致性

- `trace.start` 的 `node.id`、`trace.detail.delta` / `trace.end` / `trace.update` 的 `nodeId` 必须来自 **`TraceIdRegistry` 派生的 UUID**；
- 不允许把 `agent|foo` 之类的内部语义键直接暴露给客户端（不同 run 会冲突）；
- 同一个 run 内做 trace 关联时使用内部键 + `TraceIdRegistry`，事件与数据库都用 UUID。

### 2.3 父子关系

- `trace.start.parentId` 只能指向该 message 内**已存在的 `kind === "agent"` 节点**；
- `tool` / `reasoning` / `input` / `output` / `source` / `step` 等节点**没有 children**，不能作为 parentId；
- 若希望把"工具内部的执行细节"展示为子节点，必须把该工具的宿主 agent 节点作为 parentId（tool 节点本身不可作父）。

### 2.4 事件顺序

- `trace.start` **必须先于**该节点的任何 `trace.detail.delta` / `trace.end` / `trace.update`；
- `message.start` **必须先于** `message.delta` / `message.end` / `message.error`；
- `message.end` / `message.error` 之后**不应再向同一 `messageId` 发送 trace 事件**（客户端已把该 message 视为终态）。

### 2.5 persist 与 messageId 的关系

- `persist = true`：`messageId` 为数据库落库 ID，客户端 reload 后能从数据库恢复；但 **streaming 期间客户端仍依赖 `message.start` 先注册**，不依赖 reload；
- `persist = false`：`messageId` 为 `randomUUID()`，客户端**永远无法从数据库恢复**，只能依赖 `message.start` 的实时注册；
- 因此无论 `persist` 如何，**"没有 `message.start` 就不要发 trace"** 是硬约束。

---

## 3. 反模式（会造成 `node not found`）

| 反模式                                               | 后果                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| 为一个没有 `message.start` 的 `messageId` 推送 trace | 客户端 `trace.start` 静默丢弃；`trace.detail.delta` 打 `message not found` 警告 |
| 把独立 run 的内部 trace 直接 `ctx.report` 出去       | 客户端找不到 message，trace 全部丢弃（本 bug 的根因）                           |
| 使用 `agent\|foo` 这类语义键作为 `node.id`           | 不同 run 会冲突，客户端节点可能被覆盖或错挂                                     |
| 在 `trace.start` 之前先发 `trace.detail.delta`       | 客户端丢弃 delta，日志刷 `node not found`                                       |
| 把 `parentId` 指向 tool / reasoning 等非 agent 节点  | 客户端 warn 后 mount 到消息根，层级错乱                                         |
| 在 `message.end` / `message.error` 之后仍推送 trace  | 客户端把该 message 视为终态，后续 trace 被静默丢弃                              |

---

## 4. 如何添加新事件类型（Checklist）

1. 在 `$types/shared/chat.ts` 的 `MessageStreamEvent` / `TraceStreamEvent` 中新增结构；
2. 在渲染侧 `applyStreamEvent` 中添加对应 `case` 分支；
3. 判断该事件是否属于"某 message 下"，若是，**必须前置 `message.start`**；
4. 若新事件会挂到 trace 树，明确 `parentId` 规则（仅 agent 可作父）；
5. 写一条最小 IPC 测试：伪造事件序列 → 前端应显示树，且日志无 `node not found` / `message not found`；
6. 更新本说明书。

---

## 5. 调试准备

- **服务器端**：在 `ctx.report` 调用前后 `Logger.debug` 记录 `{ type, messageId, nodeId, parentId }`。若某个 run 的 `state.persist === false` 且 `isRoot === false`，强烈建议 **不发送 trace**（见 `PacAgent.run` 的 `withoutTraceReport`）。
- **渲染端**：`trace.detail.delta: message not found` → 服务器端 messageId 未注册；`trace.detail.delta: node not found` → 服务器端 nodeId 未 `trace.start`。两者分开排查可快速定位是"孤儿 message"还是"孤儿节点"。
- **典型排查问题**：
  1. 该条 `messageId` 是否有对应的 `message.start`？
  2. 该 `nodeId` 是否有对应的 `trace.start`？`parentId` 是否为 agent 节点？
  3. 事件顺序是否严格是 `message.start → trace.start → trace.detail.delta → trace.end → message.end`？
  4. `messageId` 是否与触发命令的 user 消息 id 发生了冲突？（对照 §6.2 第一条）

---

## 6. 纯 message 进度模式（命令类操作专用）

命令类操作（`/export` 等）的执行过程是**线性的**：读输入 → 执行 → 写输出，没有需要树状展开的"思考 / 工具调用"嵌套结构。为此提供一个只使用 message 事件汇报进度的简化模式。

**适用场景**：命令输出、脚本执行日志、批处理进度 —— 任何"一条 assistant 消息就够"的过程。

**不适用场景**：agent 执行 —— 有 reasoning、多轮工具调用、子 agent 嵌套，需要 trace 树展示。

### 6.1 客户端行为

只发送三种事件，客户端不需要任何额外适配：

| 事件            | 客户端行为                                                      |
| --------------- | --------------------------------------------------------------- |
| `message.start` | 创建一个 assistant message（使用 `agent` 字段的 identity 展示） |
| `message.delta` | 追加正文到该 message                                            |
| `message.end`   | 关闭 message，`content` 应当是完整正文，`meta.isError` 表达成败 |

**不发送任何 `trace.*` 事件**。`trace.start` / `trace.detail.delta` / `trace.end` / `trace.update` 一概不出现。

### 6.2 服务器端实现步骤

```ts
// 1) 在构造时创建独立 assistant 消息
const messageId = prjdb.saveMessage({
  sessionId: ctx.sessId,
  role: "assistant",
  content: "",
  mode: "cmd", // ← 命令输出必须用 "cmd"，见 §6.2 第 3 条
  timestamp: Date.now(),
});

// 2) 发 message.start 注册 message
ctx.report({
  type: "message.start",
  messageId,
  sessionId: ctx.sessId,
  timestamp,
  agent: { id: "export", name: "导出" },
});

// 3) 每次进度：先落库，再推实时事件（顺序反了客户端会收到未持久化的内容）
prjdb.appendMessageDelta(messageId, text);
ctx.report({ type: "message.delta", messageId, delta: text });

// 4) 成功收尾
prjdb.finishMessage(messageId, { content: fullBody, isError: false });
ctx.report({ type: "message.end", messageId, content: fullBody, meta: { isError: false } });

// 4') 失败收尾 —— 先把错误尾部作为最后一次 message.delta 下发，再 end
prjdb.appendMessageDelta(messageId, errorTail);
ctx.report({ type: "message.delta", messageId, delta: errorTail });
prjdb.finishMessage(messageId, { content: fullBody + errorTail, isError: true });
ctx.report({
  type: "message.end",
  messageId,
  content: fullBody + errorTail,
  meta: { isError: true, error: errorMessage },
});
```

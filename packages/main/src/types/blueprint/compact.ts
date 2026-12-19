// packages/main/src/types/blueprint/compact.ts
//
// 上下文压缩（compaction）相关的共享类型。
//
// 为什么独立放在这里（`$types/blueprint/`）：
//   - 类型定义需要跨越两层：
//       · 写入端：`tooldb/tools/meta-tools/compact.ts`（compact_context.execute）
//       · 读取端：`blueprint/capability/local/agent/execution.ts`（prepareStep）
//   - 若定义在任一方，会造成
//       · 或 tooldb → agent（写入端读 agent 层的类型）
//       · 或 agent → tooldb（读取端读 compact.ts 的运行时模块）
//     任一方向都会给模块图引入一条新的跨层依赖边；
//   - 类型层（`$types`）不引用任何运行时模块，天然无循环。
//
// 维护约定：
//   任何对 `PendingCompactData` / `PacToolContext` 形状的改动，必须同时核对
//   compact.ts 的 `execute` 写入点与 execution.ts 的 `prepareStep` 读取点；
//   二者对字段的判定（缺省 / null / 空串 / 非字符串）语义要一致。

/**
 * 上下文压缩数据。
 *
 * 由 `compact_context` 工具的 `execute(input, options)` 写入
 * `options.context.compact.pending`，由 agent 执行的 `prepareStep` 消费
 * （读取并清空）。
 *
 * 语义与 AI SDK `prepareStep` 的返回值对齐：
 *   - `instruction`：字符串（含空串）→ 替换整个 system prompt；
 *                    `undefined` / `null` / 非字符串 → 该字段不做替换。
 *   - `userMessage`：字符串（含空串）→ 将 messages 替换为单条 user 消息；
 *                    `undefined` / `null` / 非字符串 → 该字段不做替换。
 *
 * 两个字段都为 undefined / null 时视为"无实际请求"，`prepareStep` 返回
 * `undefined`（不做任何替换）。
 *
 * 之所以 `instruction` / `userMessage` 允许 `null`：
 *   - 与 AI SDK 的 `prepareStep` 返回值文档语义对齐（"null 等价于省略"）；
 *   - `prepareStep` 侧判断用的是 `isString(...)`（radashi），
 *     null / undefined / 非字符串一律忽略，空串按规范处理（合法覆盖）。
 */
export interface PendingCompactData {
    instruction?: string | null;
    userMessage?: string | null;
}

/**
 * 工具运行期共享上下文（`ToolLoopAgent({ toolContext })` 传入的那份对象）。
 *
 * 通过 `tool.execute(input, options)` 的第二参数 `options.context` 暴露给
 * 本次 run 里的**每一个**工具。当前只承载一个 slot：
 *   - `compact.pending`：`compact_context` 的写入槽位，`prepareStep` 消费。
 *
 * 之所以放共享类型层而不是 execution.ts 内部：
 *   - `tooldb/tools/meta-tools/compact.ts` 的 `execute` 需要按此类型收窄
 *     `options.context`（写入端）；
 *   - `execution.ts` 需要构造该类型的实例（读取端）；
 *   - 双方共享该类型，避免"某一方 cross-import 另一方"的跨层耦合。
 *
 * 运行时约束（与语义严格对齐，改动前请确认）：
 *   - **每个 executeAgent 独享一个实例**：ToolLoopAgent 的 toolContext 选项
 *     是 per-agent 的；父子 agent 各自一份，天然隔离。
 *   - **slot 单槽覆盖**：`compact.pending` 在同一 step 若被多次写入，以最后一次
 *     为准。若将来需要支持"一次 add 多条 compaction 意图"，把 `pending` 改为
 *     数组 + shift() 消费即可 —— 只需改动本类型和两端的读写点。
 *   - **不跨 run 持久化**：不进 PacRunState，不落库；run 结束即 GC。
 */
export interface PacToolContext {
    compact?: {
        pending?: PendingCompactData;
    };
}
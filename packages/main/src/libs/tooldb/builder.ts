import { tool as aiTool, type Tool, type ToolExecutionOptions } from "ai";
import type { ToolDefinition } from "./type.js";

/**
 * 将一个 ToolDefinition 构建为 AI SDK Tool。
 *
 * 两个关注点：
 *
 * 1) 类型断言：
 *    AI SDK 的 `tool()` 泛型推断在 Zod v3 与 v4 之间有结构差异，
 *    这里对 schema 与 execute 统一做 `as any` 绕过编译检查，
 *    运行期都是 StandardSchema，功能等价。
 *
 * 2) ToolCallOptions 透传（关键）：
 *    `tool()` 在运行时会以 `(input, options: ToolCallOptions)` 调用 execute。
 *    options.toolCallId 是「本次 tool 调用的稳定标识」——onToolExecutionStart
 *    与 tool.execute 双方看到同一个值。
 *
 *    run_cap 需要它来反查父 tool 的 trace 上下文（见
 *    blueprint/trace-context.ts），从而：
 *      - 拿到父 messageId（子 agent 的 trace 事件据此挂到正确 message 下）；
 *      - 拿到父 tool 节点 id（子 agent 的 agent 节点挂到该 tool 下）。
 *
 *    透传是**可选**语义：现有的、不关心 opts 的工具完全不受影响
 *    （def.execute 的第二参数是 `opts?: ToolCallOptions`，省略即 undefined）。
 *    若此处漏掉 opts 透传，只会让 run_cap 走"独立 run + 屏蔽 trace IPC"的
 *    降级路径，不会崩——这也是我们用它作为唯一断点修复的原因：
 *    改动面在 1 行之内，无需触碰 ToolMeta / GlobalToolDB / toAiTool 任一层。
 */
export function buildAiTool<TInput, TOutput>(def: ToolDefinition<TInput, TOutput>): Tool {
    return aiTool({
        description: def.description,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        inputSchema: def.inputSchema as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        outputSchema: def.outputSchema as any,
        // 透传 AI SDK 的 ToolCallOptions 作为 def.execute 的第二参数。
        // - `input as TInput` 与整段箭头的 `as any` 与 inputSchema/outputSchema 的绕过保持一致；
        // - opts 显式标注为 ToolCallOptions：避免 as any 后绕过类型检查导致 IDE 无法提示；
        // - 运行时 SDK 传入的就是 ToolCallOptions，功能等价。

        execute: ((input: unknown, opts: ToolExecutionOptions<unknown>) =>
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            def.execute(input as TInput, opts)) as any,
        ...(def.toModelOutput
            ? {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                toModelOutput: def.toModelOutput as any,
            }
            : {}),
    }) as Tool;
}
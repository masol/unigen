// packages/main/src/libs/tooldb/tools/meta-tools/invoke.ts
import Logger from "electron-log/main.js";
import { z } from "zod";
import { builtinId } from "../../naming.js";
import type { ToolDBFacade, ToolDefinition } from "../../type.js";
import { errorMessage } from "./error.js";
import { invokeToolName, searchToolsToolName } from "./names.js";
import {
    callRealTool,
    tryRepairArgs,
    validateToolArgs,
} from "./validate.js";

export { invokeToolName };

const invokeInputSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe(
            "工具 id，必须使用 search_tools / ensure_mcp 返回的**完整 id**，" +
            "形如 builtin::xxx / mcp::serverId::xxx，不要用 name、llmName 代替，" +
            "也不要自行拼接、简写或猜测 serverId；若 id 不存在，按失败提示最多重新发现一次。",
        ),
    args: z
        .unknown()
        .describe(
            "真实工具的入参。必须是符合工具发现结果中 " +
            "invocation.inputSchema 的单个 JSON 对象；不要传字符串化 JSON。",
        ),
});

export type InvokeInput = z.infer<typeof invokeInputSchema>;

const searchToolMetaId = builtinId(searchToolsToolName);
const invokeToolMetaId = builtinId(invokeToolName);

interface InvokeSuccessOutput {
    ok: true;
    tool: { id: string; name: string };
    validated: boolean;
    repaired: boolean;
    result: unknown;
    /** 实际传给目标工具的 args（可能经过修复），仅为 toModelOutput 透传保留 */
    usedArgs: unknown;
}

interface InvokeFailureOutput {
    ok: false;
    tool?: { id: string; name: string };
    error: string;
    issues?: unknown;
    receivedArgs?: unknown;
    repairedArgs?: unknown;
    repaired?: boolean;
    hint?: string;
}

type InvokeExecuteOutput = InvokeSuccessOutput | InvokeFailureOutput;

/**
 * MCP 执行结果的错误判定。
 *
 * 依据：
 * - 规范路径：`isError === true` → 明确失败；
 * - 兜底路径（重要）：部分 MCP server 忘记设置 `isError`，但把错误以
 *   `content: [{type:"text", text:"Error: ..."}]` 返回。若不识别，模型
 *   会把错误当成功，永远看不到恢复提示。
 *
 * 保守策略：
 * - 只对**首个非空 text block** 的**首词**判定；
 * - 首词必须属于明确的错误关键字（error / failed / exception / …）；
 * - 不会误判 `Errors: 0`、`failed: false`、`All tests passed` 这类正常结果。
 */
function detectMcpError(result: unknown): { isError: boolean; text: string } {
    if (result === null || typeof result !== "object") {
        return { isError: false, text: "" };
    }

    const obj = result as { isError?: unknown; content?: unknown };

    if (obj.isError === true) {
        return { isError: true, text: extractMcpErrorText(result) };
    }

    const content = obj.content;
    if (!Array.isArray(content)) {
        return { isError: false, text: "" };
    }

    const texts: string[] = [];
    for (const c of content) {
        if (c && typeof c === "object" && "text" in c) {
            const t = String((c as { text: unknown }).text ?? "");
            if (t) texts.push(t);
        }
    }
    if (texts.length === 0) {
        return { isError: false, text: "" };
    }

    const head = texts[0]!.trimStart().slice(0, 200);
    const headWordRe =
        /^(?:error|failed|fail|failure|exception|fatal|traceback|enoent|eacces|eperm|econnrefused|etimedout)\b/i;
    if (!headWordRe.test(head)) {
        return { isError: false, text: "" };
    }
    return { isError: true, text: texts.join("\n") };
}

function extractMcpErrorText(result: unknown): string {
    if (result === null || typeof result !== "object") return "";

    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
        return content
            .map((c) => {
                if (c && typeof c === "object" && "text" in c) {
                    return String((c as { text: unknown }).text ?? "");
                }
                return "";
            })
            .filter(Boolean)
            .join("\n");
    }
    if (typeof content === "string") return content;
    return "";
}

export function createInvokeToolDef(
    toolDB: ToolDBFacade,
): ToolDefinition<InvokeInput, InvokeExecuteOutput> {
    return {
        name: invokeToolName,
        description:
            "调用由 search_tools / ensure_mcp 发现的具体工具。args 为 unknown，" +
            "必须严格按照工具发现结果中的 invocation.inputSchema 组织；" +
            "不要凭工具名猜测参数，不要把 args 传成字符串化 JSON。" +
            "id 必须使用 search_tools / ensure_mcp 返回的完整 id" +
            "（形如 builtin::xxx / mcp::serverId::name），不要用 name 或 llmName 代替。" +
            "参数会先验证，失败时会尝试修复；仍失败会返回 issues，" +
            "请据此重新组织 args 后再次调用 invoke_tool。" +
            "若工具执行返回 ok:false 或 MCP 执行失败，请按返回的 error/hint 修正参数或调整策略，" +
            "不要用相同参数重复提交。" +
            "若 id 失效或找不到工具，最多重新发现一次：" +
            "先 search_tools；若仍未命中且确实需要未安装的 MCP 能力，再 search_mcp → ensure_mcp 获取新的 id。" +
            "拿到能覆盖目标的工具后立即 invoke_tool；不要在 invoke_tool/search_tools/search_mcp/ensure_mcp 之间循环。",
        inputSchema: invokeInputSchema,
        execute: async ({ id, args }) => {
            const meta = await toolDB.getToolMeta(id);
            if (!meta) {
                return {
                    ok: false,
                    error: `未找到工具: ${id}`,
                    hint:
                        "id 不存在或已失效。请按**最多一次**的重新发现流程处理：" +
                        "先调用 search_tools 用能力描述检索，" +
                        "并把返回的完整 id 原样传入；" +
                        "若 search_tools 未命中且确实需要未安装的 MCP 能力，" +
                        "再调用 search_mcp 检索可安装的 MCP，并用 ensure_mcp 安装获得完整 id。" +
                        "若新 id 仍不可用，停止并说明原因，" +
                        "不要在 invoke_tool/search_tools/search_mcp/ensure_mcp 之间循环。" +
                        "不要用 name / llmName 自行拼接 id。",
                };
            }

            if (meta.id === searchToolMetaId || meta.id === invokeToolMetaId) {
                return {
                    ok: false,
                    error: `不能通过 invoke_tool 调用元工具: ${meta.name}`,
                    hint:
                        "search_tools / invoke_tool 由框架直接挂载，请直接调用它们，" +
                        "不要通过 invoke_tool 间接调用。",
                };
            }

            let currentArgs = args;
            let repaired = false;

            // 先做参数修复，再验证。
            // 模型常见的错误是把 args 传成字符串化 JSON（如 "{}"），
            // 若不先修复，后续验证对 MCP 工具可能不生效（validated: false），
            // 字符串会被原样传给 MCP server，导致参数反序列化失败。
            const repair = tryRepairArgs(currentArgs);
            if (repair.changed) {
                currentArgs = repair.value;
                repaired = true;
            }

            const validation = await validateToolArgs(meta, currentArgs);

            if (!validation.ok) {
                return {
                    ok: false,
                    tool: { id: meta.id, name: meta.name },
                    error: "参数验证失败",
                    issues: validation.issues,
                    receivedArgs: args,
                    repairedArgs: currentArgs,
                    repaired,
                    hint:
                        "请根据工具发现结果中的 invocation.inputSchema 重新组织 args，" +
                        "确保是单个 JSON 对象并包含必填字段；然后再次调用 invoke_tool。" +
                        "不要用相同 args 重复提交。",
                };
            }

            try {
                const result = await callRealTool(meta, validation.value);

                // MCP 工具在多条路径下报告失败：
                //   1. 规范路径： { isError: true, content: [...] }
                //   2. 兜底路径： { content: [{type:"text", text:"Error: ..."}] } 但忘设 isError
                // 任何一种都必须映射为 ok: false，否则模型会把错误当成功，
                // 永远看不到 content 中的恢复提示。
                if (meta.source === "mcp") {
                    const outcome = detectMcpError(result);
                    if (outcome.isError) {
                        return {
                            ok: false,
                            tool: { id: meta.id, name: meta.name },
                            error:
                                outcome.text ||
                                "MCP 工具返回疑似错误结果（首条 content 以错误关键字开头）。",
                            hint:
                                "MCP 工具报告执行失败。请阅读 error 中的提示，" +
                                "修正参数或调整策略后重试；不要用相同参数重复提交。",
                        };
                    }
                }

                return {
                    ok: true,
                    tool: { id: meta.id, name: meta.name },
                    validated: validation.validated,
                    repaired,
                    result,
                    usedArgs: validation.value,
                };
            } catch (error) {
                return {
                    ok: false,
                    tool: { id: meta.id, name: meta.name },
                    error: errorMessage(error),
                    hint:
                        "工具执行失败。请检查参数是否符合调用规范，或改用其他工具；" +
                        "不要用相同参数重复提交。",
                };
            }
        },
        toModelOutput: async ({ output }) => {
            const out = output as InvokeExecuteOutput;

            // 失败路径：直接回 JSON。
            // InvokeFailureOutput 是我们自己定义的结构，没有 JSONValue 的索引签名，
            // 需要显式 cast 以满足 ToolResultOutput 的 { type: "json", value: JSONValue }。
            if (!out.ok) {
                return {
                    type: "json",
                    value: out as never,
                };
            }

            // 成功路径：优先透传目标工具自身的 toModelOutput。
            //
            // 这是 invoke_tool 让 read_file / read_attachment 的多模态输出
            // （图片 image block 等）能穿过 invoke_tool 的关键；
            // 若这里直接回 JSON，二进制会被序列化成数字数组，模型无法视觉解析。
            try {
                const meta = await toolDB.getToolMeta(out.tool.id);
                const rawToModelOutput = (
                    meta?.tool as { toModelOutput?: unknown } | undefined
                )?.toModelOutput;

                if (typeof rawToModelOutput === "function") {
                    const fn = rawToModelOutput as (opts: {
                        toolCallId: string;
                        input: unknown;
                        output: unknown;
                    }) => unknown | Promise<unknown>;

                    const formatted = await fn({
                        toolCallId: `invoke_tool:${out.tool.id}`,
                        input: out.usedArgs,
                        output: out.result,
                    });

                    if (formatted) {
                        // 目标工具的 toModelOutput 返回的已是 ToolResultOutput；
                        // 这里 unknown → ToolResultOutput 的契约由目标工具自身保证。
                        return formatted as never;
                    }
                }
            } catch (error) {
                Logger.warn(
                    `[ToolDB] invoke_tool: 透传 ${out.tool.id} 的 toModelOutput 失败，降级为 JSON。`,
                    error,
                );
            }

            // fallback：剥除内部字段 usedArgs，其余字段原样保留。
            // 与失败路径同理，自定义结构需要 cast 以满足 { value: JSONValue }。
            return {
                type: "json",
                value: {
                    ok: true,
                    tool: out.tool,
                    validated: out.validated,
                    repaired: out.repaired,
                    result: out.result,
                } as never,
            };
        },
    };
}
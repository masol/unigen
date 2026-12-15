// packages/main/src/libs/tooldb/tools/meta-tools/schema.ts
import Logger from "electron-log/main.js";
import { z } from "zod";
import type { ToolMeta } from "../../type.js";
import { invokeToolName } from "./names.js";

export interface SchemaNode {
    type?: string;
    enum?: unknown[];
    items?: SchemaNode;
    properties?: Record<string, SchemaNode>;
    required?: string[];
    description?: string;
    anyOf?: SchemaNode[];
    oneOf?: SchemaNode[];
    jsonSchema?: SchemaNode | PromiseLike<SchemaNode>;
    [key: string]: unknown;
}

/**
 * zod schema → 普通 JSON Schema。
 * 使用 zod 官方 z.toJSONSchema；失败返回 null，不阻断检索。
 */
function zodToJsonSchema(schema: z.ZodType): SchemaNode | null {
    if (typeof z.toJSONSchema !== "function") {
        Logger.warn(
            "[ToolDB] z.toJSONSchema 不可用，调用规范将省略 schema。",
        );
        return null;
    }

    try {
        const r = z.toJSONSchema(schema, { io: "input" });
        return r && typeof r === "object" ? (r as SchemaNode) : null;
    } catch (error) {
        Logger.warn(
            "[ToolDB] zod schema 转 JSON Schema 失败，调用规范将省略。",
            error,
        );
        return null;
    }
}

/**
 * 把“可能是 Zod、可能是普通 JSON Schema、也可能是 AI SDK jsonSchema() 包装”
 * 的值规范化为普通 JSON Schema 对象。
 *
 * AI SDK 包装的 .jsonSchema 可能是对象，也可能是 PromiseLike（惰性 schema）。
 */
export async function normalizeToJsonSchema(
    schema: unknown,
): Promise<SchemaNode | null> {
    if (!schema) return null;

    if (schema instanceof z.ZodType) {
        return zodToJsonSchema(schema);
    }

    if (typeof schema !== "object") return null;

    const obj = schema as SchemaNode;

    if ("jsonSchema" in obj) {
        try {
            const js = await Promise.resolve(obj.jsonSchema);
            return js && typeof js === "object" ? js : null;
        } catch (error) {
            Logger.warn(
                "[ToolDB] 读取工具 JSON Schema 失败，调用规范将省略。",
                error,
            );
            return null;
        }
    }

    if (
        "type" in obj ||
        "properties" in obj ||
        "anyOf" in obj ||
        "oneOf" in obj
    ) {
        return obj;
    }

    return null;
}

export async function describeSchema(
    schema: unknown,
): Promise<SchemaNode | null> {
    return normalizeToJsonSchema(schema);
}

export function getInputSchema(meta: ToolMeta): unknown {
    return (
        meta.inputSchema ??
        (meta.tool as unknown as { inputSchema?: unknown }).inputSchema
    );
}

export function getOutputSchema(meta: ToolMeta): unknown {
    return (
        meta.outputSchema ??
        (meta.tool as unknown as { outputSchema?: unknown }).outputSchema
    );
}

// ─────────────────────────────────────────────────────────────
// 工具清单（listing）共享结构
//
// `search_tools` / `ensure_mcp` 等“发现类”元工具都返回同样的清单形状，
// 用来告诉调用方如何通过 `invoke_tool` 实际执行目标工具。
// 放在 schema.ts 是为了：
//   1. 与 SchemaNode / describeSchema 等 schema 工具同源，避免
//      “search_mcp → search” 之类的横向依赖；
//   2. `invocation` 字段本身就是 schema 包装，天然属于这里。
// ─────────────────────────────────────────────────────────────

/**
 * 一次工具调用的规范描述。
 *
 * - `callWith` 固定为 `invoke_tool` 的工具名；
 * - `args` 提示必须传入单个 JSON 对象，不要字符串化；
 * - `inputSchema` / `outputSchema` 由工具的 AI SDK schema 归一化而来；
 * - `rules` 是给模型的硬约束（不可省略）。
 */
export interface InvocationSpec {
    callWith: string;
    args: string;
    inputSchema: SchemaNode | string;
    outputSchema: SchemaNode | string;
    rules: string[];
}

/**
 * 工具清单的单项。
 *
 * - `id` 是唯一调用标识（`builtin::xxx` / `mcp::serverId::name`），
 *   必须原样传给 `invoke_tool`；
 * - `name` 是原始工具名，仅为阅读用；
 * - `source` 标识来源（`builtin` / `mcp` / …）；
 * - `score` 仅在启用 Rerank 时出现，不具备跨查询可比性。
 */
export interface ToolListingItem {
    id: string;
    name: string;
    description: string;
    source: string;
    score?: number;
    invocation: InvocationSpec;
}

/**
 * 工具清单输出。`search_tools` 与 `ensure_mcp` 共用同一结构，
 * 调用方可以用同一套逻辑处理两者的返回值。
 */
export interface ToolListingOutput {
    tools: ToolListingItem[];
    guidance?: string;
    hint?: string;
}

/**
 * 由 `ToolMeta` 构造一个 `InvocationSpec`。
 *
 * 供 `search_tools` / `ensure_mcp` 等工具在返回结果时复用；避免
 * 每个工具各自实现一份不一致的调用规范。
 */
export async function buildInvocationSpec(
    meta: ToolMeta,
): Promise<InvocationSpec> {
    const inputSchema = await describeSchema(getInputSchema(meta));
    const outputSchema = await describeSchema(getOutputSchema(meta));

    return {
        callWith: invokeToolName,
        args:
            "args 必须是符合 inputSchema 的单个 JSON 对象；" +
            "调用 invoke_tool 时 id 必须原样使用工具发现结果中返回的完整 id" +
            "（形如 builtin::xxx / mcp::serverId::name），不要用 name 或 llmName。",
        inputSchema:
            inputSchema ??
            "未声明：请严格依据 description 组织参数，并先最小化调用验证。",
        outputSchema:
            outputSchema ??
            "未声明：输出无需按 schema 验证，以实际返回为准。",
        rules: [
            "先阅读 inputSchema，再组织 args。",
            "不要编造字段；必填字段必须提供。",
            "参数验证失败时按返回的 issues 重新组织 args。",
            "必须通过 invoke_tool 执行，不要直接调用真实工具。",
            "发现结果已能覆盖目标时，立即通过 invoke_tool 执行；不要为了确认而继续 search_tools/search_mcp。",
            "发现类工具返回空结果或失败时，遵循其 hint 的停止条件；不要循环 search_tools ↔ search_mcp ↔ ensure_mcp。",
            "工具执行返回 ok:false 或疑似 MCP 错误时，按返回的 error/hint 修正参数或调整策略，不要用相同 args 重复提交。",
        ],
    };
}
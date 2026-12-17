// packages/main/src/libs/tooldb/to-ai-tool.ts
import { jsonSchema, type Tool } from "ai";
import Logger from "electron-log/main.js";
import type { ToolMeta } from "./type.js";

function looksLikeAiSdkSchema(schema: unknown): boolean {
    if (!schema || typeof schema !== "object") return false;
    const s = schema as Record<string, unknown>;

    // AI SDK jsonSchema() 产物：同时存在 jsonSchema 和 validate 键
    // validate 的值可以是 undefined（AI SDK 类型定义中为可选字段）
    if ("jsonSchema" in s && s.jsonSchema !== undefined && "validate" in s) {
        return true;
    }

    if (typeof s.safeParse === "function") return true;
    if (typeof s.parse === "function") return true;

    const std = s["~standard"];
    if (
        std &&
        typeof std === "object" &&
        typeof (std as { validate?: unknown }).validate === "function"
    ) {
        return true;
    }

    return false;
}

function isBareJsonSchema(schema: unknown): schema is Record<string, unknown> {
    if (!schema || typeof schema !== "object") return false;
    const s = schema as Record<string, unknown>;
    if (typeof s.type === "string") return true;
    if (s.properties && typeof s.properties === "object") return true;
    if (Array.isArray(s.anyOf) || Array.isArray(s.oneOf) || Array.isArray(s.allOf)) {
        return true;
    }
    if (s.items !== undefined) return true;
    return false;
}

export function toAiTool(meta: ToolMeta): Tool {
    const t = meta.tool as unknown as Record<string, unknown> | undefined;
    if (!t || typeof t !== "object") {
        Logger.error(
            `[ToolDB] 工具 ${meta.id} 的 tool 不是对象，调用方将无法挂载。`,
            { source: meta.source },
        );
        return meta.tool;
    }

    const schema = t.inputSchema ?? t.parameters;
    if (schema === undefined || schema === null) {
        return meta.tool;
    }

    if (looksLikeAiSdkSchema(schema)) {
        return meta.tool;
    }

    if (isBareJsonSchema(schema)) {
        const wrapped = jsonSchema(schema as Parameters<typeof jsonSchema>[0]);
        const newTool: Record<string, unknown> = { ...t, inputSchema: wrapped };
        if ("parameters" in t) newTool.parameters = wrapped;
        return newTool as unknown as Tool;
    }

    Logger.warn(
        `[ToolDB] 工具 ${meta.id} 的 inputSchema 不是 AI SDK 可识别的 Schema 形态，` +
        `调用时可能触发 "schema is not a function"。请检查构造路径（builtin / mcp / mcp_local）。`,
        {
            source: meta.source,
            serverId: meta.serverId,
            schemaType: typeof schema,
            schemaKeys: Object.keys(schema as Record<string, unknown>),
        },
    );

    return meta.tool;
}
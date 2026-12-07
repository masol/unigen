// packages/main/src/libs/toolspec/schema.ts
//
// JSON Schema 子集 → zod schema。
//
// 【支持子集】
//   type: object / string / number / integer / boolean / array / null
//   type: [a, b, ...]  → union
//   properties / required / items / enum / default / description
//   minLength / maxLength / minimum / maximum / pattern
//
// 【不支持】
//   - $ref / allOf / oneOf / anyOf（oneOf 可换成 type 数组）
//   - additionalProperties 逻辑推理（只用于决定是否允许未知字段）
//   - format（不做正则/语义校验）
//   遇到时**打 warn 并忽略该字段**，不抛错。

import Logger from "electron-log/main.js";
import { z } from "zod";

type JsonSchema = Record<string, unknown>;

export function jsonSchemaToZod(input: JsonSchema): z.ZodType {
    if (!input || typeof input !== "object") {
        return z.unknown();
    }

    const type = input.type;
    if (Array.isArray(type)) {
        const members = type
            .map((t) => jsonSchemaToZod({ ...input, type: t }))
            .filter((s): s is z.ZodType => Boolean(s));
        if (members.length === 0) return z.unknown();
        if (members.length === 1) return members[0]!;
        return z.union(
            members as [
                z.ZodType,
                z.ZodType,
                ...z.ZodType[],
            ],
        );
    }

    switch (type) {
        case "object":
            return buildObject(input);
        case "array":
            return buildArray(input);
        case "string":
            return buildString(input);
        case "number":
            return buildNumber(input, false);
        case "integer":
            return buildNumber(input, true);
        case "boolean":
            return decorate(z.boolean(), input);
        case "null":
            return z.null();
        case undefined:
            if (input.enum) return buildEnum(input);
            return decorate(z.unknown(), input);
        default: {
            Logger.warn(
                `[toolspec] 不支持 JSON Schema type：${String(type)}；按 unknown 处理。`,
            );
            return decorate(z.unknown(), input);
        }
    }
}

function buildObject(input: JsonSchema): z.ZodType {
    const properties = input.properties;
    const additional = input.additionalProperties;

    if (!properties || typeof properties !== "object") {
        const value = typeof additional === "object" && additional
            ? jsonSchemaToZod(additional as JsonSchema)
            : z.unknown();
        return decorate(z.record(z.string(), value), input);
    }

    const required = new Set(
        Array.isArray(input.required)
            ? input.required.filter((s): s is string => typeof s === "string")
            : [],
    );

    const shape: Record<string, z.ZodType> = {};
    for (const [key, raw] of Object.entries(
        properties as Record<string, unknown>,
    )) {
        if (!raw || typeof raw !== "object") continue;
        const fieldDef = raw as JsonSchema;
        let field = jsonSchemaToZod(fieldDef);
        if (fieldDef.default !== undefined) {
            shape[key] = field;
            continue;
        }
        if (!required.has(key)) {
            field = field.optional();
        }
        shape[key] = field;
    }

    let obj = z.object(shape);
    if (additional === false) {
        obj = obj.strict();
    } else {
        obj = obj.passthrough();
    }
    return decorate(obj, input);
}

function buildArray(input: JsonSchema): z.ZodType {
    const items = input.items;
    const inner = items && typeof items === "object"
        ? jsonSchemaToZod(items as JsonSchema)
        : z.unknown();
    let arr = z.array(inner);
    if (typeof input.minItems === "number") arr = arr.min(input.minItems);
    if (typeof input.maxItems === "number") arr = arr.max(input.maxItems);
    return decorate(arr, input);
}

function buildString(input: JsonSchema): z.ZodType {
    if (Array.isArray(input.enum) && input.enum.every((v) => typeof v === "string")) {
        return buildEnum(input);
    }
    let s = z.string();
    if (typeof input.minLength === "number") s = s.min(input.minLength);
    if (typeof input.maxLength === "number") s = s.max(input.maxLength);
    if (typeof input.pattern === "string") {
        try {
            s = s.regex(new RegExp(input.pattern));
        } catch (err) {
            Logger.warn(
                `[toolspec] pattern 编译失败，已忽略：${String(input.pattern)}（${err instanceof Error ? err.message : String(err)
                }）`,
            );
        }
    }
    return decorate(s, input);
}

function buildEnum(input: JsonSchema): z.ZodType {
    const values = Array.isArray(input.enum) ? input.enum : [];
    if (values.length === 0) return decorate(z.unknown(), input);
    const literals = values.map((v) => z.literal(v as never));
    if (literals.length === 1) return decorate(literals[0]!, input);
    // ZodLiteral<never>[] 与 z.union 要求的 tuple 不直接兼容；
    // 通过 unknown 中转是官方推荐做法，类型上安全（union 输入是 ZodType）。
    const tuple = literals as unknown as [
        z.ZodType,
        z.ZodType,
        ...z.ZodType[],
    ];
    return decorate(z.union(tuple), input);
}

function buildNumber(input: JsonSchema, integer: boolean): z.ZodType {
    let n = integer ? z.number().int() : z.number();
    if (typeof input.minimum === "number") n = n.min(input.minimum);
    if (typeof input.maximum === "number") n = n.max(input.maximum);
    return decorate(n, input);
}

function decorate<T extends z.ZodType>(schema: T, input: JsonSchema): T {
    let out: z.ZodType = schema;
    if (typeof input.description === "string" && input.description.trim()) {
        out = out.describe(input.description);
    }
    if ("default" in input) {
        out = out.default(input.default as never);
    }
    return out as T;
}
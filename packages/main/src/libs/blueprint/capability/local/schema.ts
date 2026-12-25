import { throwPrecondition } from "$libs/utils/err.js";
import type { Tool } from "ai";
import Logger from "electron-log/main.js";
import { z } from "zod";
import type { ToolRef } from "./type.js";

/* ============================================================================
 * 对外导出(本文件共三个入口)
 *   - jsonSchemaToZod       编译期将 front matter 的 inputs/outputs 转为 Zod
 *   - renderOutputSemantics 把 outputs 转为"最终回复要点"追加到子 agent 自身 prompt
 *   - buildToolDoc          生成工具目录(父 agent 的 {{_BI_tool}})
 * ========================================================================== */

/**
 * JSON Schema → ZodObject。
 *
 * 支持两类输入：
 *   1. 标准 object JSON Schema → 直接返回 z.ZodObject；
 *   2. 非 object 的简易 schema（如 `{ type: string, description: ... }`，
 *      LLM 常见假想写法）→ 自动包裹为 `z.object({ [key]: <schema> })`，
 *      字段名优先取 raw.required 中第一个字符串，否则默认 "content"。
 *
 * 依赖 zod >= 4.3.0 的原生 z.fromJSONSchema()。
 *
 * **x-file 字段的处理策略**：
 *   `z.fromJSONSchema()` 会忽略未知的 vendor extension（如 `x-file: true`），
 *   字段仍按 `type: string` / `type: array + items.type: string` 走 zod 校验。
 *   这是**有意为之**的：
 *     - zod 校验只负责确保 LLM 传的是字符串（而不是 object / 数字等异类值）；
 *     - "从 inputs 摘除 + 转附件" 由运行期 `executeAgent` 通过 `extractFileInputs`
 *       完成，两者职责分离；
 *     - 若未来想让 zod 校验层更"严格"（比如加 path 白名单 pattern），可由
 *       schema 作者显式写 `pattern`，本函数不做隐式约束。
 *
 * @param lenient 非严格模式。为 true 时解析失败不抛异常，返回宽松对象兜底。
 */
export function jsonSchemaToZod(
    raw: Record<string, unknown> | undefined,
    field: "inputs" | "outputs",
    sourcePath: string,
    lenient = false,
): z.ZodObject<z.ZodRawShape> {
    if (!raw || typeof raw !== "object" || Object.keys(raw).length === 0) {
        return z.object({});
    }

    const fallback = (msg: string): z.ZodObject<z.ZodRawShape> => {
        if (lenient) {
            Logger.warn(`${msg}（lenient 模式，已回退为宽松对象）`);
            return z.object({}).catchall(z.any()) as z.ZodObject<z.ZodRawShape>;
        }
        throwPrecondition(msg);
        return z.object({}); // unreachable
    };

    try {
        const schema = z.fromJSONSchema(raw as never);
        if (schema instanceof z.ZodObject) {
            return schema as z.ZodObject<z.ZodRawShape>;
        }
        if (schema instanceof z.ZodType) {
            // 非 object schema（如 { type: string, description }）→ 包裹为 object
            const key = pickWrappedKey(raw);
            return z.object({ [key]: schema }) as z.ZodObject<z.ZodRawShape>;
        }
        return fallback(
            `[PAC] front matter.${field} 无法转换为 Zod (${sourcePath})`,
        );
    } catch (e) {
        if (!lenient && e instanceof Error && e.message.startsWith("[PAC]")) {
            throw e;
        }
        return fallback(
            `[PAC] front matter.${field} 转换失败: ${e instanceof Error ? e.message : String(e)
            } (${sourcePath})`,
        );
    }
}

/**
 * 当 schema 顶层不是 object 时，选择包裹用的字段名。
 * 优先取 raw.required 中第一个字符串，否则默认 "content"。
 */
function pickWrappedKey(raw: Record<string, unknown>): string {
    const required = raw.required;
    if (Array.isArray(required)) {
        for (const k of required) {
            if (typeof k === "string" && k.trim()) return k;
        }
    }
    return "content";
}

/**
 * 把 outputs schema 转为"最终回复要点清单"。
 *
 * 由 compiler 在编译期拼到 agent 自身 systemTemplate 末尾,指引 LLM
 * 在自然语言回复中覆盖这些要点,而不是强制返回 JSON。
 *
 * 实证:强制结构化输出会显著降低 LLM 推理质量,它要兼顾业务和序列化。
 * 以"覆盖要点"的方式引导更稳,也让父 agent 的 LLM 读文本比反序列化更自然。
 *
 * @returns markdown 列表(不含标题);若 schema 为空或非 object,返回 null
 */
export async function renderOutputSemantics(outputSchema: unknown): Promise<string | null> {
    const json = await normalizeToJsonSchema(outputSchema);
    const lines = renderObjectFields(json, 0, "output");
    if (lines.length === 0) return null;
    return lines.join("\n");
}

/**
 * 生成工具目录(markdown)。空 refs 时返回占位提示。
 *
 * 本函数不写二级标题,由调用方(模板作者或 compiler 自动追加)负责,
 * 避免 "## 可用工具 + {{_BI_tool}}" 展开后双标题。
 *
 * 返回语义的两种展示方式:
 *   - 子 agent(LLM-backed):以"覆盖以下要点"方式列字段,返回是一段文本;
 *   - 非 LLM 工具(builtin / MCP / search):按字段列表展示,返回是结构化对象。
 *
 * **x-file 字段提示**：
 *   若子 agent 的 `fileFields` 非空，`renderObjectFields` 会在工具目录的
 *   "调用参数"列表里，为顶层匹配的字段追加「**文件路径**（相对项目根）」的
 *   说明。原因：
 *   编译期的 `jsonSchemaToZod` 转换会把 `x-file` vendor extension 丢弃，
 *   上游 schema 转回 JSON 后已无该标记；只能从 `ref.agent.fileFields`
 *   重放信息。这样调用方 LLM（父 agent）读 tool doc 时才能知道"这个字段
 *   应该填文件路径，而不是文件内容文本"。
 *
 *   **只在顶层匹配**：`fileFields` 的值来自 `parseFileFields`（v1 只识别
 *   顶层 properties），递归到嵌套对象后**不再传** fileFields，避免嵌套层
 *   恰好同名的字段被误标。
 */
export async function buildToolDoc(refs: ToolRef[]): Promise<string> {
    if (refs.length === 0) {
        return "_当前 agent 未声明任何工具。_";
    }

    const sections: string[] = [TOOL_DOC_PREAMBLE];

    for (const ref of refs) {
        const extTool: Tool | null = ref.meta?.tool ?? ref.local?.tool ?? null;
        const isAgent = !!ref.agent;
        const mcpInfo = ref.mcpLocal?.tool;

        const description = ref.mcpLocal
            ? (mcpInfo?.description ?? "").trim() || "_未提供描述_"
            : (ref.agent?.description ?? ref.local?.description ?? "").trim() ||
            (readToolDescription(extTool) ?? "").trim() ||
            "_未提供描述_";

        // 局部 MCP 编译期探测失败时没有 inputSchema
        const probeFailed = !!ref.mcpLocal && mcpInfo?.inputSchema === undefined;

        const inSchema: unknown = ref.mcpLocal
            ? mcpInfo?.inputSchema
            : ref.agent?.inputSchema ??
            ref.local?.inputSchema ??
            ref.meta?.inputSchema ??
            (extTool as { inputSchema?: unknown } | null)?.inputSchema;

        const outSchema: unknown =
            ref.agent?.outputSchema ??
            ref.meta?.outputSchema ??
            (extTool as { outputSchema?: unknown } | null)?.outputSchema;

        const lines: string[] = [];
        lines.push(`### \`${ref.key}\``);
        lines.push("");
        lines.push(description);
        lines.push("");

        if (probeFailed) {
            lines.push("**调用参数**:参数定义未知(编译期连接失败)。调用前请先尝试无参数调用或查阅外部文档。");
        } else {
            const paramLines = renderObjectFields(
                await normalizeToJsonSchema(inSchema),
                0,
                "input",
                // 子 agent 的 x-file 字段：从 ref.agent.fileFields 取名字，
                // 在渲染结果后追加"**文件路径**（相对项目根）"提示 ——
                // zod → JSON Schema 的往返路径会丢掉 x-file 标记。
                isAgent ? ref.agent?.fileFields : undefined,
            );
            if (paramLines.length > 0) {
                lines.push("**调用参数**(作为单一对象传入,字段如下):");
                lines.push("");
                lines.push(paramLines.join("\n"));
            } else {
                lines.push("**调用参数**:无字段,传入空对象 `{}` 即可。");
            }
        }

        const retLines = renderObjectFields(await normalizeToJsonSchema(outSchema), 0, "output");
        if (isAgent) {
            lines.push("");
            if (retLines.length > 0) {
                lines.push("**返回**:一段文本(通常为自然语言汇报,无需解析),内容应涵盖以下要点:");
                lines.push("");
                lines.push(retLines.join("\n"));
            } else {
                lines.push("**返回**:一段文本(自然语言汇报,直接阅读理解)。");
            }
        } else if (retLines.length > 0) {
            lines.push("");
            lines.push("**返回**(单一对象,字段如下):");
            lines.push("");
            lines.push(retLines.join("\n"));
        }

        sections.push(lines.join("\n"));
    }

    return sections.join("\n\n").trimEnd();
}

/* ============================================================================
 * 内部实现
 * ========================================================================== */

/**
 * 工具目录开头的"调用约定"说明。统一告诉父 LLM 三件事:
 *   1. 调用参数以单一对象形式传入(即使只有一个字段);
 *   2. 工具若失败会以异常形式返回,错误消息自动进入对话上下文;
 *   3. 子 agent 类工具返回一段文本,直接阅读理解即可,无需解析。
 */
const TOOL_DOC_PREAMBLE =
    "**调用约定**:" +
    "调用参数一律作为**单一对象**传入(即使只有一个字段);" +
    "工具若执行失败会以**异常**形式返回,错误消息会自动进入你的对话上下文," +
    "你据此决策重试或改走其它路径即可,无需自己构造错误消息;" +
    "子 agent 类工具返回**一段文本**(通常是自然语言汇报),直接阅读理解即可。";

interface SchemaNode {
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

/** Zod → 普通 JSON Schema 对象;失败返回 null */
function zodToJsonSchema(schema: z.ZodType): SchemaNode | null {
    if (typeof z.toJSONSchema !== "function") {
        Logger.warn("[PAC] z.toJSONSchema 不可用,工具目录将省略 schema");
        return null;
    }
    try {
        const r = z.toJSONSchema(schema, { io: "input" });
        return r && typeof r === "object" ? (r as SchemaNode) : null;
    } catch (e) {
        Logger.warn(`[PAC] schema 转 JSON Schema 失败(工具目录将省略):`, e);
        return null;
    }
}

/**
 * 把"可能是 Zod,也可能是 JSON Schema,也可能是 AI SDK jsonSchema() 包装"
 * 的值规范化为普通 JSON Schema 对象,供渲染器消费。
 * AI SDK 包装的 .jsonSchema 可能是对象,也可能是 PromiseLike(惰性 schema)。
 */
async function normalizeToJsonSchema(schema: unknown): Promise<SchemaNode | null> {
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
        } catch (e) {
            Logger.warn("[PAC] 读取工具 JSON Schema 失败(工具目录将省略参数):", e);
            return null;
        }
    }
    if ("type" in obj || "properties" in obj || "anyOf" in obj || "oneOf" in obj) {
        return obj;
    }
    return null;
}

/** schema 节点 → 紧凑类型表达式(TS 风格) */
function typeExpr(schema: SchemaNode | null | undefined): string {
    if (!schema) return "any";

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map((v) => JSON.stringify(v)).join(" | ");
    }

    const union = schema.anyOf ?? schema.oneOf;
    if (Array.isArray(union) && union.length > 0) {
        const parts = union.map((s) => typeExpr(s)).filter((s) => s && s !== "any");
        if (parts.length > 0) return parts.join(" | ");
    }

    const t = schema.type;
    if (t === "array") {
        const items = schema.items ?? {};
        if (items.type === "object") return "object[]";
        if (Array.isArray(items.enum) && items.enum.length > 0) {
            return `(${items.enum.map((v) => JSON.stringify(v)).join(" | ")})[]`;
        }
        return `${items.type ?? "any"}[]`;
    }
    if (t === "object") return "object";
    return typeof t === "string" ? t : "any";
}

/**
 * 对象 schema → markdown 列表。
 *
 * - context "input":所有字段都标 必填/选填,帮助调用方 LLM 组装对象时不漏项
 * - context "output":必有字段只给类型,只对可选字段标 选填,减少噪音
 *
 * `fileFields`（可选）：当字段名出现在这套 file-fields 里时，在描述/后缀
 * 位置追加"是文件路径"的显式提示。这是为了弥补 zod 转换丢失 `x-file`
 * vendor extension 的信息损失——`jsonSchemaToZod` 只能保留类型信息，无法
 * 保留 x-file 语义；tool doc 层通过 `ref.agent?.fileFields` 从编译产物
 * 侧补回来。
 *
 * **只在当前层（顶层）查 fileFields**：递归到嵌套对象 / 数组 object 时，
 * **不再传** fileFields —— v1 `parseFileFields` 只识别顶层 properties，
 * 嵌套层即使有个字段恰好同名，也不应被误标为 file 字段。若未来 v1 升级
 * 为支持嵌套 x-file，递归层需要相应传入子层匹配的 fileFields。
 */
function renderObjectFields(
    schema: SchemaNode | null | undefined,
    indent: number,
    context: "input" | "output",
    fileFields?: readonly { path: string[]; array: boolean }[],
): string[] {
    if (!schema || schema.type !== "object" || !schema.properties) return [];

    const required = new Set<string>(
        Array.isArray(schema.required) ? schema.required : [],
    );
    // 用于快速判断"当前层字段是否为 x-file"；只匹配 path 长度 1 的 spec
    // （v1 只支持顶层；嵌套 spec 不会出现在此）。
    const fileFieldMap = new Map<string, boolean>();
    if (fileFields) {
        for (const spec of fileFields) {
            if (spec.path.length === 1) {
                fileFieldMap.set(spec.path[0], spec.array);
            }
        }
    }

    const pad = "  ".repeat(indent);
    const out: string[] = [];

    for (const [key, field] of Object.entries(schema.properties)) {
        if (!field || typeof field !== "object") continue;

        const type = typeExpr(field);
        const desc = typeof field.description === "string" ? field.description.trim() : "";
        const isRequired = required.has(key);
        const isFileField = fileFieldMap.has(key);

        const label =
            context === "input"
                ? `(${type}, ${isRequired ? "必填" : "选填"})`
                : isRequired
                    ? `(${type})`
                    : `(${type}, 选填)`;

        // x-file 标注：只在 input 上下文里追加，因为 x-file 只对"调用方填什么"
        // 有语义；output 上下文本身没有 x-file 参与编译。
        const fileTag = isFileField && context === "input"
            ? " — **文件路径**（相对项目根，本工具会自动读取文件内容，不要直接传文件内容文本）"
            : "";

        const isObjectNest = field.type === "object" && !!field.properties;
        const isArrayOfObject =
            field.type === "array" &&
            !!field.items &&
            field.items.type === "object" &&
            !!field.items.properties;

        if (isObjectNest) {
            const suffix = desc ? `: ${desc},含:` : ",含:";
            out.push(`${pad}- \`${key}\` ${label}${fileTag}${suffix}`);
            // **不传 fileFields**：嵌套同名 key 不应被误标为 x-file。
            out.push(...renderObjectFields(field, indent + 1, context));
        } else if (isArrayOfObject && field.items) {
            const suffix = desc ? `: ${desc},每项含:` : ",每项含:";
            out.push(`${pad}- \`${key}\` ${label}${fileTag}${suffix}`);
            // 同上：不传 fileFields。
            out.push(...renderObjectFields(field.items, indent + 1, context));
        } else {
            const suffix = desc ? `: ${desc}` : "";
            out.push(`${pad}- \`${key}\` ${label}${fileTag}${suffix}`);
        }
    }

    return out;
}

function readToolDescription(tool: Tool | null): string | undefined {
    if (!tool) return undefined;
    const d = (tool as { description?: unknown }).description;
    if (typeof d === "string") return d;
    if (typeof d === "function") {
        try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const r = (d as (o: any) => unknown)({ context: undefined });
            return typeof r === "string" ? r : undefined;
        } catch {
            return undefined;
        }
    }
    return undefined;
}
// packages/main/src/libs/tooldb/tools/net/fetch.ts
import { getRunnerContextWithNull } from "$libs/project/controllers/tls.js";
import { combineSignals } from "$libs/utils/signal.js";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { toPreferredPath } from "../path-utils.js";
import { resolveWritePathWithPermission } from "../permit-util.js";

const MAX_INLINE_CHARS = 200_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const inputSchema = z.object({
    url: z.url().describe("要请求的 URL。"),
    method: z
        .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
        .default("GET")
        .describe("HTTP 方法，默认 GET。"),
    headers: z
        .record(z.string(), z.string())
        .optional()
        .describe("附加请求头，例如 Authorization、Content-Type。"),
    body: z
        .string()
        .optional()
        .describe("请求体，仅 POST/PUT/PATCH 时使用。"),
    timeout_ms: z
        .number()
        .int()
        .positive()
        .max(120_000)
        .default(30_000)
        .describe("请求超时（毫秒），默认 30000。超时与外部取消信号同时生效。"),
    follow_redirects: z
        .boolean()
        .default(true)
        .describe(
            "是否自动跟随 3xx 重定向。默认 true。设为 false 时返回原始 3xx 响应，" +
            "Location 头位于 headers 中，可手动决定是否继续。对不信任的目标建议设为 false 以防 SSRF。",
        ),
    output_path: z
        .string()
        .trim()
        .optional()
        .describe("将原始响应体保存到项目目录内的路径（可选）。"),
});

const outputSchema = z.object({
    ok: z.literal(true),
    status: z.number().int(),
    statusText: z.string(),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    contentType: z.string().optional(),
    durationMs: z.number().nonnegative(),
    size: z.number().int().nonnegative(),
    content: z.string().nullable(),
    truncated: z.boolean(),
    isJson: z.boolean(),
    redirectLocation: z.string().optional(),
    outputPath: z.string().optional(),
    outputAbsolutePath: z.string().optional(),
    hint: z.string().optional(),
});

export type FetchInput = z.infer<typeof inputSchema>;
export type FetchOutput = z.infer<typeof outputSchema>;

// ─── 文本检测（三点采样 + UTF-8 校验）────────────────────────

/**
 * 基于内容的文本/二进制启发式判断。
 *
 * 比单点"可打印字符比例"更稳健：
 *   1. NUL 字节（0x00）是二进制的最强信号（UTF-16 除外，但此场景主要处理 UTF-8）；
 *   2. 三点采样（起始/中间/末尾各 24 字节）避免单点误判，与 istextorbinary 的思路一致；
 *   3. UTF-8 有效性优先：能通过严格 UTF-8 解码的 buffer 几乎必然是文本。
 */
function looksLikeText(buffer: Buffer): boolean {
    if (buffer.length === 0) return true;

    // 1. NUL 检查：文本（UTF-8/ASCII）不包含 0x00
    if (buffer.includes(0)) return false;

    // 2. 三点采样
    const sampleSize = 24;
    const samples: Buffer[] = [buffer.subarray(0, Math.min(sampleSize, buffer.length))];
    if (buffer.length > sampleSize * 2) {
        const mid = Math.floor(buffer.length / 2);
        samples.push(buffer.subarray(mid, mid + sampleSize));
        samples.push(buffer.subarray(buffer.length - sampleSize));
    } else if (buffer.length > sampleSize) {
        samples.push(buffer.subarray(buffer.length - sampleSize));
    }

    // 3. UTF-8 有效性验证（优先）
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        return true;
    } catch {
        // 非有效 UTF-8，继续启发式检查（例如 GBK 编码的中文文本）
    }

    // 4. 启发式：可打印字节比例
    let printable = 0;
    let total = 0;
    for (const sample of samples) {
        for (const byte of sample) {
            total++;
            if (
                byte === 0x09 || // tab
                byte === 0x0a || // LF
                byte === 0x0d || // CR
                (byte >= 0x20 && byte <= 0x7e) || // ASCII 可打印
                byte >= 0x80 // 高位字节（可能是多字节字符）
            ) {
                printable++;
            }
        }
    }
    return total > 0 && printable / total > 0.9;
}

function isTextLike(contentType: string | undefined, buffer: Buffer): boolean {
    const mime = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mime) {
        if (
            mime.startsWith("text/") ||
            mime === "application/json" ||
            mime === "application/xml" ||
            mime === "application/javascript" ||
            mime.endsWith("+json") ||
            mime.endsWith("+xml")
        ) {
            return true;
        }
        if (
            mime.startsWith("image/") ||
            mime.startsWith("audio/") ||
            mime.startsWith("video/") ||
            mime === "application/octet-stream" ||
            mime === "application/pdf" ||
            mime.startsWith("application/vnd.") ||
            mime === "application/zip"
        ) {
            return false;
        }
    }
    return looksLikeText(buffer);
}

// ─── JSON 格式化 ──────────────────────────────────────────

function tryPrettyJson(
    text: string,
    contentType?: string,
): { content: string; isJson: boolean } {
    const mime = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
    const looksJson = mime.includes("json") || /^\s*[[{]/.test(text);
    if (!looksJson) return { content: text, isJson: false };
    try {
        return {
            content: JSON.stringify(JSON.parse(text), null, 2),
            isJson: true,
        };
    } catch {
        return { content: text, isJson: false };
    }
}


export const fetchTool: ToolDefinition<FetchInput, FetchOutput> = {
    name: "fetch",
    description:
        "发起 HTTP 请求并返回响应，用于调用 API 接口（发送 JSON/表单/自定义头、获取结构化数据）。" +
        "返回状态码、响应头、以及响应体：JSON 会 pretty-print 便于阅读，文本直接返回，二进制内容返回 null（可用 output_path 落地）。" +
        "默认自动跟随重定向；若目标不可信，可设 follow_redirects=false 手动检查 3xx 的 Location 头以防 SSRF。" +
        "要抓取网页正文（文章、文档、HTML 页面）请用 web_fetch；要把文件下载到本地请用 download。",
    inputSchema,
    outputSchema,
    execute: async ({
        url,
        method,
        headers,
        body,
        timeout_ms,
        follow_redirects,
        output_path,
    }) => {
        const ctx = getRunnerContextWithNull();
        const signal = combineSignals(ctx?.signal, timeout_ms);
        const startedAt = Date.now();

        try {
            const res = await fetch(url, {
                method,
                headers,
                body: method === "GET" || method === "HEAD" ? undefined : body,
                signal,
                redirect: follow_redirects ? "follow" : "manual",
            });

            const contentType = res.headers.get("content-type") ?? undefined;
            const headerObj: Record<string, string> = {};
            res.headers.forEach((value, key) => {
                headerObj[key] = value;
            });

            const redirectLocation = follow_redirects
                ? undefined
                : (res.headers.get("location") ?? undefined);

            const base = {
                ok: true as const,
                status: res.status,
                statusText: res.statusText,
                url: res.url || url,
                headers: headerObj,
                contentType,
                durationMs: Date.now() - startedAt,
                size: 0,
                content: null as string | null,
                truncated: false,
                isJson: false,
                ...(redirectLocation ? { redirectLocation } : {}),
            };

            if (method === "HEAD") {
                const length = Number(res.headers.get("content-length") ?? 0);
                return { ...base, size: length || 0 };
            }

            const buffer = Buffer.from(await res.arrayBuffer());
            if (buffer.length > MAX_RESPONSE_BYTES) {
                throw new Error(
                    `响应体 ${buffer.length} 字节超过上限 ${MAX_RESPONSE_BYTES}；可改用 output_path 保存后处理，或改用 download 工具。`,
                );
            }

            base.size = buffer.length;

            let outputAbs: string | undefined;
            if (output_path) {
                outputAbs = await resolveWritePathWithPermission(output_path);
                if (outputAbs) {
                    await fs.mkdir(dirname(outputAbs), { recursive: true });
                    await fs.writeFile(outputAbs, buffer);
                }
            }

            const textLike = isTextLike(contentType, buffer);
            if (!textLike) {
                return {
                    ...base,
                    ...(outputAbs
                        ? {
                            outputPath: toPreferredPath(outputAbs),
                            outputAbsolutePath: outputAbs,
                        }
                        : {}),
                    hint: "响应为二进制内容，未内联返回。可设置 output_path 保存后用 read_file 查看。",
                };
            }

            const raw = buffer.toString("utf8");
            const { content: formatted, isJson } = tryPrettyJson(raw, contentType);
            const truncated = formatted.length > MAX_INLINE_CHARS;
            const content = truncated
                ? formatted.slice(0, MAX_INLINE_CHARS) +
                `\n...[内容过长，已截断 ${formatted.length - MAX_INLINE_CHARS} 字符]`
                : formatted;

            return {
                ...base,
                content,
                truncated,
                isJson,
                ...(outputAbs
                    ? {
                        outputPath: toPreferredPath(outputAbs),
                        outputAbsolutePath: outputAbs,
                    }
                    : {}),
            };
        } finally {
            // AbortSignal.timeout 的定时器在 Node.js 中是 unref 的，
            // 无需手动清理；复合信号的生命周期随 fetch 结束而结束。
        }
    },
};
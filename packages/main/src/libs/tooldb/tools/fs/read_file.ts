// packages/main/src/libs/tooldb/tools/fs/read_file.ts
import { loadTextFileStrict } from "$libs/searchsrv/file-text-loader.js";
import Logger from "electron-log/main.js";
import { fileTypeFromFile } from "file-type";
import { isText } from "istextorbinary";
import mime from "mime";
import { promises as fs } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { toProjectRelative } from "../path-utils.js";
import { resolveReadPathVfs } from "./target-cmd-vfs.js";

/**
 * 内联给模型的单文件体积上限（工具调用侧）。
 * 超过只返回文本说明，避免撑爆请求体/上下文。
 */
const MAX_INLINE_BYTES = 900_000; // 20 * 1024 * 1024;

/**
 * 内联 media（图片/音频/视频）给模型时的 Base64 长度上限（工具调用侧）。
 *
 * 报错 `Range of input length should be [1, 1048576]` 来自 Provider/SDK 的输入长度校验层，
 * 针对的是**最终 Base64 字符串的字符数**，而非原始字节数。1048576 即 1 MiB 字符。
 * 阈值可按实际 Provider 限制调整（更保守可降为 900_000）。
 */
const MAX_INLINE_BASE64_LENGTH = 900_000; // 1024 * 1024;

/** 少数扩展名会探测出非标准 IANA 类型，provider 往往只认规范值。 */
const MEDIA_TYPE_ALIASES: Record<string, string> = {
    "image/jpg": "image/jpeg",
    "image/pjpeg": "image/jpeg",
    "image/x-png": "image/png",
    "audio/mp3": "audio/mpeg",
    "audio/x-mp3": "audio/mpeg",
    "audio/x-wav": "audio/wav",
    "audio/m4a": "audio/mp4",
    "audio/x-m4a": "audio/mp4",
    "audio/aac": "audio/aac",
    "video/mov": "video/quicktime",
    "video/x-m4v": "video/mp4",
};

export const convertSchema = z
    .enum(["smart", "on", "off"])
    .optional()
    .default("smart")
    .describe(
        "转换策略。smart（默认）：Office/PDF 等二进制文档转换为 Markdown，" +
        "HTML/CSV/源码/纯文本等文本类原文返回，图片/音频/视频作为多模态素材嵌入。" +
        "on：所有输入强制转换为 Markdown（图片 OCR、音频转写等取决于转换器能力）。" +
        "off：仅文本类原文返回，其余所有文件作为二进制素材嵌入。",
    );

const inputSchema = z.object({
    path: z
        .string()
        .trim()
        .min(1)
        .describe(
            "要读取并交给模型的文件路径。**cwd 是项目目录**：" +
            "优先传相对 项目目录 的路径；绝对路径仅在文件确实位于 项目目录 外时使用。" +
            "相对路径会基于 项目目录 解析为绝对路径。",
        ),
    convert: convertSchema,
});

const outputSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("text"),
        path: z.string().describe("展示给模型的绝对路径。"),
        effectivePath: z
            .string()
            .optional()
            .describe("内部实际读取路径；供工具实现使用，不应展示给模型。"),
        relativePath: z
            .string()
            .optional()
            .describe("项目目录 内文件的相对 项目目录 路径；文件在 项目目录 外时省略。"),
        mime: z.string().describe("检测到的 MIME 类型。"),
        markdown: z
            .string()
            .describe("转换或原文返回的文本。空字符串表示内容或转换结果为空。"),
    }),
    z.object({
        kind: z.literal("media"),
        path: z.string().describe("展示给模型的绝对路径。"),
        effectivePath: z
            .string()
            .optional()
            .describe("内部实际读取路径；供工具实现使用，不应展示给模型。"),
        relativePath: z
            .string()
            .optional()
            .describe("项目目录 内文件的相对 项目目录 路径；文件在 项目目录 外时省略。"),
        mime: z.string().describe("检测到的 MIME 类型。"),
    }),
]);

export type FileMarkdownInput = z.infer<typeof inputSchema>;
export type FileMarkdownOutput = z.infer<typeof outputSchema>;

async function detectMime(absPath: string): Promise<string> {
    const mimeType = mime.getType(absPath);
    if (mimeType) {
        return mimeType;
    }
    const detected = await fileTypeFromFile(absPath);
    return detected?.mime ?? "application/octet-stream";
}

function normalizeMediaType(mimeType: string): string {
    const normalized = mimeType.split(";")[0]!.trim().toLowerCase();
    return MEDIA_TYPE_ALIASES[normalized] ?? normalized;
}

function isTextLikeMime(mimeType: string): boolean {
    return (
        mimeType.startsWith("text/") ||
        mimeType === "application/json" ||
        mimeType === "application/xml" ||
        mimeType.endsWith("+json") ||
        mimeType.endsWith("+xml")
    );
}

function isMedia(mimeType: string): boolean {
    return (
        mimeType.startsWith("image/") ||
        mimeType.startsWith("audio/") ||
        mimeType.startsWith("video/")
    );
}

function formatBytes(bytes: number): string {
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/* ============================================================================
 * 内联 content part 渲染：单一实现、两处调用
 *
 * 从原 toModelOutput 拆出的公共函数，供：
 *   1. `fileMarkdownToolDef.toModelOutput`（工具调用侧，默认走 MAX_INLINE_* 紧凑值）；
 *   2. `capability/local/agent/attachments.ts` 的 user message 组装（传宽松值）。
 *
 * 两处共用一份逻辑，避免 MIME 检测 / media→base64 / file-part shape 的漂移。
 * 差异仅在 `options.maxInlineBytes` 与 `options.maxInlineBase64Length`。
 *
 * 返回类型刻意**不 import `ai` 的 FilePart / TextPart / ToolResultOutput**：
 * `ToolResultOutput` 未从 `ai` 顶层导出；`FilePart.data` 与
 * `ToolResultOutput["content"]` 里 file part 的 `data: FileData` 约束宽窄
 * 也不一致。用自定义窄 shape（`FileMarkdownContentPart`）：
 *   - 结构上同时满足 `UserContent` 的 part 与 `ToolResultOutput["content"]`；
 *   - 只要 AI SDK 的 file-part 基本 shape 不变就不需要动这份类型；
 *   - 一旦 SDK 升级导致不兼容，tsserver 会立刻报错提醒。
 * ========================================================================== */

/** FileData 的窄形态：与 AI SDK 7 的 FileData 兼容（`data` + `url` 两种 tag）。 */
export type FileMarkdownFileData =
    | { type: "data"; data: string | Uint8Array }
    | { type: "url"; url: URL };

/**
 * 可直接内联给模型的 content part。
 *
 * - `{ type: 'text', text }`：文本内容（文件正文 / header / 超限说明）。
 * - `{ type: 'file', data, mediaType, filename? }`：多模态素材（图片/音视频）。
 *   与 AI SDK 7 的 FilePart 结构兼容，也与 ToolResultOutput["content"].value
 *   里的 file part 兼容。
 */
export type FileMarkdownContentPart =
    | { type: "text"; text: string }
    | {
        type: "file";
        data: FileMarkdownFileData;
        mediaType: string;
        filename?: string;
    };

export interface RenderFileMarkdownOptions {
    /**
     * 单文件原始字节数上限（超过则返回文本说明，不内联）。
     * 默认 `MAX_INLINE_BYTES` (900_000)。
     */
    maxInlineBytes?: number;
    /**
     * Base64 编码长度上限（超限则返回文本说明，不内联）。
     * 默认 `MAX_INLINE_BASE64_LENGTH` (900_000)。
     *
     * **真正发送给 provider 的字符数上限**：不同 provider 单图上限差异较大
     * （Anthropic ~5 MB 总量；OpenAI / Google 20 MB）。默认值 900_000 是给
     * Provider 层 1 MiB 字符硬墙留的安全余量。
     */
    maxInlineBase64Length?: number;
}

/**
 * 把 `fileMarkdownToolDef.execute` 的输出转换成内联 content parts。
 *
 * 与旧 `toModelOutput` 逻辑逐字一致，只是：
 *   - 函数化后可直接复用；
 *   - 支持传入自定义 `maxInlineBytes` / `maxInlineBase64Length`。
 *
 * 返回结构（三选一）：
 *   - 文本文件 → 2 条 text（头部说明 + markdown）；
 *   - 超限 media → 1 条 text（写明超限原因）；
 *   - 内联 media → 1 条 text 头部 + 1 条 file（图片走 base64；音视频走 bytes）。
 */
export async function renderFileMarkdownToContentParts(
    output: FileMarkdownOutput,
    options: RenderFileMarkdownOptions = {},
): Promise<FileMarkdownContentPart[]> {
    const maxInlineBytes = options.maxInlineBytes ?? MAX_INLINE_BYTES;
    const maxInlineBase64Length =
        options.maxInlineBase64Length ?? MAX_INLINE_BASE64_LENGTH;

    const effectivePath = output.effectivePath ?? output.path;
    const filename = basename(output.path);
    const mediaType = normalizeMediaType(output.mime);
    const preferredPath = output.relativePath ?? output.path;

    const textHeader =
        `读取文件: ${filename} (${output.mime})，` +
        `后续优先使用相对路径: ${preferredPath}（绝对路径: ${output.path}）。`;

    if (output.kind === "text") {
        return [
            {
                type: "text",
                text:
                    `文件: ${filename} (${output.mime})，` +
                    `后续优先使用相对路径: ${preferredPath}（绝对路径: ${output.path}）。`,
            },
            { type: "text", text: output.markdown || "（文件内容为空）" },
        ];
    }

    // ── kind === "media" ──────────────────────────────────────────────
    const { size } = await fs.stat(effectivePath);
    if (size > maxInlineBytes) {
        return [
            {
                type: "text",
                text:
                    `${textHeader}文件大小 ${formatBytes(size)}，` +
                    `超过内联上限 ${formatBytes(maxInlineBytes)}，未把内容注入上下文。` +
                    `如需处理请改用其他工具分段读取。`,
            },
        ];
    }

    // 内联 media 时，最终发送给 Provider 的 Base64 长度才是真正瓶颈。
    // 用文件大小估算 base64 长度（N 字节 → ceil(N / 3) * 4 字符，与 toString("base64") 精确一致），
    // 超限则不读入内存、直接返回文本说明，避免触发 Provider 的
    // `Range of input length should be [1, 1048576]`。
    const estimatedBase64Length = Math.ceil(size / 3) * 4;

    if (estimatedBase64Length > maxInlineBase64Length) {
        Logger.warn(
            `[read_file] toModelOutput media skipped (over limit): ` +
            `filename=${filename}, mediaType=${mediaType}, ` +
            `bytes=${size}, base64Length=${estimatedBase64Length}, ` +
            `limit=${maxInlineBase64Length}`,
        );
        return [
            {
                type: "text",
                text:
                    `${textHeader}文件 Base64 长度 (${estimatedBase64Length}) 超过 ` +
                    `内联上限 ${maxInlineBase64Length}（原始大小 ${formatBytes(size)}），` +
                    `未将内容注入模型上下文。请压缩/缩小文件后重试，或改用其他专业工具处理。`,
            },
        ];
    }

    Logger.debug(
        `[read_file] toModelOutput media: ` +
        `filename=${filename}, mediaType=${mediaType}, ` +
        `bytes=${size}, base64Length=${estimatedBase64Length}, ` +
        `limit=${maxInlineBase64Length}`,
    );

    const bytes = await fs.readFile(effectivePath);

    if (mediaType.startsWith("image/")) {
        return [
            { type: "text", text: textHeader },
            {
                type: "file", // v7 维护中的 file 类型
                mediaType,
                filename, // 可选，加上有助于模型理解文件来源
                data: {
                    type: "data", // 标记为内联数据
                    data: bytes.toString("base64"), // 纯 base64，不带 data: 前缀
                },
            },
        ];
    }

    return [
        { type: "text", text: textHeader },
        {
            type: "file",
            mediaType,
            filename,
            data: { type: "data", data: bytes },
        },
    ];
}

export const fileMarkdownToolDef: ToolDefinition<
    FileMarkdownInput,
    FileMarkdownOutput
> = {
    name: "read_file",
    description:
        "读取指定文件并交给模型。**cwd 是项目目录**：优先传相对 项目目录 的路径，" +
        "绝对路径仅在文件确实位于 项目目录 外时使用。默认 smart：二进制文档转 Markdown，" +
        "文本类原文返回，图片/音频/视频作为多模态素材注入。convert 可选 on（全部强转 Markdown）" +
        "或 off（仅文本原文，其余二进制嵌入）。相对路径基于当前 项目目录 解析为绝对路径。",
    inputSchema,
    outputSchema,
    execute: async ({ path: rawPath, convert }) => {
        const trimmed = rawPath.trim();
        if (!trimmed) {
            throw new Error("path 不能为空。");
        }

        const resolved = resolveReadPathVfs(trimmed);
        const absPath = resolved.effectiveAbsolutePath;
        const displayAbsPath = resolved.displayAbsolutePath;

        const stat = await fs.stat(absPath);
        if (!stat.isFile()) {
            throw new Error(`不是普通文件: ${absPath}`);
        }

        const relativePath = toProjectRelative(displayAbsPath) ?? undefined;
        const mimeType = await detectMime(absPath);

        if (convert !== "on" && isMedia(mimeType)) {
            return {
                kind: "media",
                path: displayAbsPath,
                effectivePath: absPath,
                ...(relativePath ? { relativePath } : {}),
                mime: mimeType,
            };
        }

        const buffer = await fs.readFile(absPath);

        if (convert === "on") {
            const markdown = await loadTextFileStrict(absPath, buffer);
            return {
                kind: "text",
                path: displayAbsPath,
                effectivePath: absPath,
                ...(relativePath ? { relativePath } : {}),
                mime: mimeType,
                markdown,
            };
        }

        const textFile =
            isText(basename(absPath), buffer) ?? isTextLikeMime(mimeType);

        if (textFile) {
            const markdown = buffer.toString("utf-8");
            return {
                kind: "text",
                path: displayAbsPath,
                effectivePath: absPath,
                ...(relativePath ? { relativePath } : {}),
                mime: mimeType,
                markdown,
            };
        }

        if (convert === "off") {
            return {
                kind: "media",
                path: displayAbsPath,
                effectivePath: absPath,
                ...(relativePath ? { relativePath } : {}),
                mime: mimeType,
            };
        }

        const markdown = await loadTextFileStrict(absPath, buffer);
        return {
            kind: "text",
            path: displayAbsPath,
            effectivePath: absPath,
            ...(relativePath ? { relativePath } : {}),
            mime: mimeType,
            markdown,
        };
    },

    /**
     * 工具调用侧（紧凑上限，默认 `MAX_INLINE_*`）。
     *
     * 只做"把 content part 数组包进 `{ type: 'content', value: [...] }`"——
     * 真正的转换逻辑全部在 `renderFileMarkdownToContentParts`。
     *
     * 若未来工具调用侧也要调整上限，请在此处传入 options，不要改逻辑。
     */
    toModelOutput: async ({ output }) => ({
        type: "content",
        value: await renderFileMarkdownToContentParts(output),
    }),
};
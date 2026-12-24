// packages/main/src/libs/blueprint/capability/local/agent/attachments.ts
//
// 用户上传附件（ctx.files）到 AI SDK 7 user message content 的转换。
//
// 背景与原则：
// - 用户上传的图片/文档应被模型**直接看到**：走 user message 的多模态 content
//   （TextPart / FilePart），不再通过 "read_attachment" 工具让 AI 主动读取。
// - 原因：AI SDK 7 / 多数 provider（尤其 OpenAI 兼容协议）下，工具结果中的
//   媒体无法保证透传——要么被 stringify 成 base64 文本、要么被丢弃，模型
//   看不到像素。而 user message 是视觉输入的通用入口。
// - 只对根 agent 生效：子 agent 的输入由父 agent 通过结构化 inputs 显式传递，
//   不存在 ctx.files 语义。
// - **复用 read_file 的工具链路**（`fileMarkdownToolDef.execute` +
//   `renderFileMarkdownToContentParts`），保证 MIME 检测、文本/媒体判断、
//   转换策略、base64 编码、file-part shape 与既有 read_file 工具完全一致。
//
// **与工具调用的唯一差异**：内联体积上限（见下方 USER_MESSAGE_MAX_*）。

import {
    fileMarkdownToolDef,
    renderFileMarkdownToContentParts,
    type FileMarkdownContentPart,
} from "$libs/tooldb/tools/fs/read_file.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import Logger from "electron-log/main.js";
import path from "node:path";
import { getErrorMessage } from "radashi";

/**
 * 用户消息侧的 content part 形状。
 * 复用 `FileMarkdownContentPart`：与 AI SDK 7 的 `UserContent` 数组元素
 * 结构兼容（`{ type: 'text', text }` 与 `{ type: 'file', data, mediaType }`）。
 */
export type AttachmentUserPart = FileMarkdownContentPart;

/**
 * 用户消息侧的内联体积上限。
 *
 * **为什么比 read_file 工具侧（900_000）大**：
 * - read_file 工具由 Agent 主动调用，结果在 messages 里**永久驻留**、**跨轮
 *   重发**，紧凑非常重要；900 K base64 是给 Provider 层 1 MiB 硬墙留的安全
 *   余量，多张叠加容易爆。
 * - 用户上传的附件用户意图明确，且**通常只在本轮出现**（`history.ts` 的
 *   历史回放只保留 `content: string`，不含 files 内容）；不会跨轮累积。
 * - 常见真实尺寸：截屏 1280~1920px 通常 500 KB~1 MB；手机照片 2~4 MB。
 *   900 K（≈ 660 KB 原图）会误杀大量正常截图。
 *
 * 数值选择依据（按"覆盖大多数 provider 硬上限的最小安全区"）：
 *   - Anthropic Claude: 单个请求所有 image **累计 ~5 MB**（最紧的一家）；
 *   - OpenAI / Google: 单图 20 MB。
 * 取 ~4.9 MB 原图 / ~6.5 MB base64，比 Anthropic 5 MB 略紧但覆盖了绝大多数
 * 实际场景。若目标 provider 全是 OpenAI / Google，可自行调高。
 *
 * **注意**：本上限是"每张"。Anthropic 的"整个请求所有 image 之和 5 MB" 需要在
 * 上游组装多图时另加 total cap（例如超过 N 张时降级/拒绝，或先压缩）——
 * 这是 `buildAttachmentUserParts` 层或更上层的业务决策，不在本文件里做
 * 自动策略。
 */
const USER_MESSAGE_MAX_INLINE_BYTES = 5_000_000; // ~5 MB 原图
const USER_MESSAGE_MAX_INLINE_BASE64_LENGTH = 6_500_000; // ~4.9 MB 原图（Anthropic 5 MB 前留 10% 余量）

export interface AttachmentInfo {
    rawPath: string;
    absPath: string;
    fileName: string;
}

function resolveAttachmentPath(ctx: IRunnerContext, rawPath: string): string {
    // 已是绝对路径时直接返回：getPath 会把绝对路径当相对路径再拼一次项目根目录，
    // 导致 /home/a/f.png 变成 <projectRoot>/home/a/f.png。
    if (path.isAbsolute(rawPath)) {
        return rawPath;
    }

    try {
        const prj = ctx.prj as { getPath?: (p: string) => string } | undefined;
        if (prj?.getPath) {
            return prj.getPath(rawPath);
        }
    } catch (e) {
        Logger.debug(`[PAC] 解析附件路径失败: ${rawPath}`, e);
    }
    return path.resolve(rawPath);
}

function getBaseName(value: string): string {
    const normalized = value.replace(/\\/g, "/");
    const parts = normalized.split("/");
    return parts[parts.length - 1] || value;
}

function collectAttachments(ctx: IRunnerContext): {
    attachments: AttachmentInfo[];
    specialCount: number;
} {
    const rawFiles = Array.isArray(ctx.files) ? ctx.files : [];
    const specialAttachments: string[] = [];
    const attachments: AttachmentInfo[] = [];

    for (const file of rawFiles) {
        if (typeof file !== "string") continue;

        const rawPath = file.trim();
        if (!rawPath) continue;

        // `::` 开头为系统内部标记（不透明），不由用户上传链路处理，跳过。
        if (rawPath.startsWith("::")) {
            specialAttachments.push(rawPath);
            continue;
        }

        const absPath = resolveAttachmentPath(ctx, rawPath);
        attachments.push({
            rawPath,
            absPath,
            fileName: getBaseName(rawPath) || rawPath,
        });
    }

    return {
        attachments,
        specialCount: specialAttachments.length,
    };
}

/**
 * 把 `ctx.files` 处理后的内容直接作为 user message 的 content parts。
 *
 * 只供**根 agent** 使用：子 agent 的输入由父 agent 通过结构化 inputs 显式
 * 传递，不存在 `ctx.files` 语义。
 *
 * 处理链路：
 *   `fileMarkdownToolDef.execute({ path, convert: "smart" })` →
 *   `renderFileMarkdownToContentParts(output, { …USER_MESSAGE_MAX_* })` →
 *   parts 数组
 *
 * 与 read_file 工具调用的**唯一差异**是内联体积上限：user message 侧宽松
 * （见 `USER_MESSAGE_MAX_*` 注释）。
 *
 * 失败容错：单个附件读取/转换失败时降级为文本提示，不阻断其余附件。
 * 全部失败也不 throw——最差返回 []，由调用方决定如何处理。
 */
export async function buildAttachmentUserParts(
    ctx: IRunnerContext,
): Promise<AttachmentUserPart[]> {
    const { attachments, specialCount } = collectAttachments(ctx);

    if (attachments.length === 0) {
        if (specialCount > 0) {
            Logger.debug(
                `[PAC] 本次仅有 ${specialCount} 个 "::" 开头的内部附件，未处理`,
            );
        }
        return [];
    }

    const parts: AttachmentUserPart[] = [];

    for (const att of attachments) {
        try {
            const output = await fileMarkdownToolDef.execute({
                path: att.absPath,
                convert: "smart",
            });
            const contentParts = await renderFileMarkdownToContentParts(output, {
                maxInlineBytes: USER_MESSAGE_MAX_INLINE_BYTES,
                maxInlineBase64Length: USER_MESSAGE_MAX_INLINE_BASE64_LENGTH,
            });
            parts.push(...contentParts);
        } catch (e) {
            Logger.warn(
                `[PAC] 附件 ${att.fileName} (${att.rawPath}) 处理失败，已降级为文本说明`,
                e,
            );
            parts.push({
                type: "text",
                text: `[附件 ${att.fileName} 处理失败: ${getErrorMessage(e)}]`,
            });
        }
    }

    return parts;
}
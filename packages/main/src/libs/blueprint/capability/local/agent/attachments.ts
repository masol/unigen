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
//
// 两个入口（共用同一内核 processAttachments）：
//   - `buildAttachmentUserParts(ctx)`          —— 从 `ctx.files` 读（用户上传 /
//     run_agent 显式 files 参数）；
//   - `buildAttachmentUserPartsFromPaths(paths, ctx)` —— 显式路径数组（x-file
//     文件字段，子 agent schema 显式声明的文件输入）。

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
 * 附件列表处理的公共内核：对每个 attachment 走 `read_file` 的同一路径，返回
 * 可直接嵌入 user message content 的 parts 数组。任何单个附件处理失败时
 * 降级为一段文本说明，不阻断其它附件。
 *
 * 不依赖 ctx：仅依赖 `attachment.absPath` 与 `attachment.fileName`。
 */
async function processAttachments(
    attachments: AttachmentInfo[],
): Promise<AttachmentUserPart[]> {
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

/**
 * `ctx.files` → user message 附件 parts（用户上传 / run_agent 显式 files 参数）。
 *
 * 供**根 agent** 或 `run_agent` 消费：调用方通过 `RunOptions.allowAttachment`
 * 决定是否处理本入口（见 `executeAgent` 中 `allowAttachment` 的语义）。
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

    return processAttachments(attachments);
}

/**
 * 显式路径数组 → user message 附件 parts。
 *
 * 用于 `x-file` 文件字段（子 agent schema 显式声明的文件输入）。与
 * `buildAttachmentUserParts` 复用同一处理内核：一次路径解析 + 一次
 * `read_file` + 一次 content part 渲染，MIME / base64 / inline 上限策略
 * 完全一致。
 *
 * 路径来源差异（安全性考量）：
 * - `buildAttachmentUserParts` 读 `ctx.files`（用户上传 / run_agent 显式
 *   files 参数）；
 * - 本函数读 `fileInputPaths`（来自 schema x-file 字段，值是 LLM 通过
 *   inputs 传入的路径字符串）——**不会绕过路径解析**：`resolveAttachmentPath`
 *   对绝对路径放行、相对路径拼项目根，与原 `ctx.files` 行为一致。
 *   （安全边界属于上层 schema 决策，不在本层加规则。若未来要对 LLM 传入的
 *   路径设项目相对白名单，应在 `run_agent` 的 input schema 或
 *   `scopeRunnerContext` 统一处理，以免与 read_file、fileContent 等其它
 *   入口重复实现。）
 *
 * 空输入或全部无效时返回 `[]`；单个路径处理失败按 processAttachments 的
 * 降级策略处理。
 *
 * **`::` 开头路径跳过**：与 `collectAttachments` 的语义保持一致 —— `::`
 * 是内部标记（如 `::placeholder` 等），语义上不是用户文件路径。虽然 x-file
 * 路径来自 LLM 输入、通常不应填 `::xxx`，但若 LLM 误填或构造出这种路径，
 * 直接跳过（debug log）而非尝试读盘再 `ENOENT` 降级为文本，避免噪声。
 */
export async function buildAttachmentUserPartsFromPaths(
    paths: readonly string[],
    ctx: IRunnerContext,
): Promise<AttachmentUserPart[]> {
    if (paths.length === 0) return [];

    const attachments: AttachmentInfo[] = [];
    for (const rawPath of paths) {
        if (typeof rawPath !== "string") continue;
        const trimmed = rawPath.trim();
        if (!trimmed) continue;

        // `::` 开头路径为系统内部标记，跳过 —— 与 collectAttachments 一致。
        if (trimmed.startsWith("::")) {
            Logger.debug(
                `[PAC] file 字段路径 "${trimmed}" 为系统内部标记，已跳过（buildAttachmentUserPartsFromPaths）`,
            );
            continue;
        }

        const absPath = resolveAttachmentPath(ctx, trimmed);
        attachments.push({
            rawPath: trimmed,
            absPath,
            fileName: getBaseName(trimmed) || trimmed,
        });
    }

    if (attachments.length === 0) return [];
    return processAttachments(attachments);
}
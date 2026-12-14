// packages/main/src/libs/loader/skill/install.ts
//
// Skill 安装统一入口：
// - 按来源分派：URL → remote.ts；本地 .md → 单文件安装；其它本地路径 → 归档安装；
// - 提供"归档安装失败 → SKILL.md 单文件回退"的编排（installSkillFromUrlWithFallback）。
//
// 安装实现全部位于 core.ts，本文件通过 re-export 保持 `install.js` 的历史导出面。
//
// 依赖方向（无循环）：
//   install.ts → core.ts, remote.ts
//
// 注：`installSkill` / `installSkillFromUrlWithFallback` 目前**不会**被任何
// skill 目录内文件反向依赖，因此上游可以静态 import；不再需要动态 import
// 的循环打破技巧。

import Logger from "electron-log/main.js";
import {
    type InstalledSkill,
    type InstallSkillOptions,
    installSkillFromArchiveFile,
    installSkillFromSkillMdContent,
    installSkillFromSkillMdFile,
    installSkillFromSkillMdUrl,
    isAbortError,
    isMarkdownFilePath,
    makeAbortError,
} from "./core.js";
import { installSkillFromUrl } from "./remote.js";

// 与 core.ts 保持一致的对外类型。
export type { InstalledSkill, InstallSkillOptions };

// 安装实现：保持历史从 install.js 可导入。
    export {
        installSkillFromArchiveFile,
        installSkillFromSkillMdContent,
        installSkillFromSkillMdFile,
        installSkillFromSkillMdUrl
    };

/**
 * 安装 Skill。
 *
 * 入口按来源分派：
 * - `http(s)://...`：走远程安装。若 `options.skillMdUrl` 存在，会启用
 *   "归档失败 → SKILL.md 单文件安装"的回退；
 * - 本地 `*.md` 文件：当作 SKILL.md 单文件安装（技能目录取自 SKILL.md 的 name）；
 * - 其它本地路径：当作归档安装（zip/tar 等）。
 *
 * 归档安装与单文件安装的具体语义见 core.ts 中
 * `installSkillFromArchiveFile` / `installSkillFromSkillMdFile` 的文档。
 */
export async function installSkill(
    source: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    const trimmed = source.trim();
    if (!trimmed) {
        throw new Error("Skill 来源不能为空");
    }

    if (/^https?:\/\//i.test(trimmed)) {
        if (options.skillMdUrl?.trim()) {
            return installSkillFromUrlWithFallback(trimmed, options);
        }
        return installSkillFromUrl(trimmed, options);
    }

    if (isMarkdownFilePath(trimmed)) {
        return installSkillFromSkillMdFile(trimmed, options);
    }

    return installSkillFromArchiveFile(trimmed, options);
}

/**
 * 远程安装 + SKILL.md 回退。
 *
 * 语义：
 * 1. 先按 `archiveUrl` 走远程归档安装（`remote.ts` 的 `installSkillFromUrl`）；
 * 2. 归档安装失败时，若 `options.skillMdUrl` 存在，则回退为"只下载 SKILL.md
 *    并作为单文件技能安装"；
 * 3. 两步都失败时抛错，`cause` 保留回退阶段的错误，原始错误放入 message，
 *    便于上层定位"归档失败"还是"回退也失败"。
 *
 * 调用方取消（`options.signal` 触发）不会被当作可回退的失败。
 */
export async function installSkillFromUrlWithFallback(
    archiveUrl: string,
    options: InstallSkillOptions = {},
): Promise<InstalledSkill> {
    const trimmed = archiveUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error(`Skill 来源 URL 非法: ${archiveUrl}`);
    }

    const fallbackUrl = options.skillMdUrl?.trim();

    try {
        return await installSkillFromUrl(trimmed, options);
    } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) {
            throw isAbortError(error)
                ? error
                : makeAbortError(`安装已取消：${trimmed}`);
        }

        if (!fallbackUrl) {
            throw error;
        }

        Logger.warn(
            `[Skill] 归档安装失败，回退到 SKILL.md 单文件安装: ` +
            `archive=${JSON.stringify(trimmed)}, ` +
            `fallback=${JSON.stringify(fallbackUrl)}`,
            error,
        );

        try {
            return await installSkillFromSkillMdUrl(fallbackUrl, options);
        } catch (fallbackError) {
            Logger.error(
                `[Skill] SKILL.md 回退安装也失败: url=${JSON.stringify(fallbackUrl)}`,
                fallbackError,
            );

            const originalMessage =
                error instanceof Error ? error.message : String(error);
            const fallbackMessage =
                fallbackError instanceof Error
                    ? fallbackError.message
                    : String(fallbackError);

            const wrapped = new Error(
                `归档安装与 SKILL.md 回退安装均失败: ${originalMessage} | ${fallbackMessage}`,
            );
            (wrapped as Error & { cause?: unknown }).cause = fallbackError;
            throw wrapped;
        }
    }
}
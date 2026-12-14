// packages/main/src/libs/loader/skill/remote.ts
//
// 远程 Skill 安装：下载归档 → 归档安装 → 清理临时目录。
//
// 安装实现位于 core.ts；本文件只负责下载与清理。依赖方向：
//   remote.ts → core.ts（installSkillFromArchiveFile）
// 无反向依赖。
//
// 导出接口保持不变：`InstallSkillFromUrlOptions` / `installSkillFromUrl`。

import { throwUnprocessable } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { ensureDir, remove } from "fs-extra";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { download } from "../downloader.js";
import {
    installSkillFromArchiveFile,
    type InstalledSkill,
    type InstallSkillOptions,
} from "./core.js";

export type InstallSkillFromUrlOptions = Pick<
    InstallSkillOptions,
    "headers" | "signal" | "label"
>;

const ARCHIVE_EXT_RE =
    /\.(?:tar\.bz2|tbz2|tbz|tar\.gz|tgz|tar\.xz|txz|zip|tar|bz2|xz)$/i;

function inferArchiveFileName(url: string): string {
    try {
        const parsed = new URL(url);
        const base = posix.basename(parsed.pathname);
        if (base && ARCHIVE_EXT_RE.test(base)) return base;
    } catch {
        // 非法 URL 由调用方 / downloader 处理。
    }

    // DeepSkill Market 的下载接口通常不带扩展名，但内容固定为 zip。
    return "skill.zip";
}

function isGithubUrl(url: string): boolean {
    try {
        const host = new URL(url).hostname.toLowerCase();
        return host === "github.com" || host.endsWith(".github.com");
    } catch {
        return false;
    }
}

/**
 * 从 URL 下载并安装 Skill 归档。
 *
 * - 下载统一走 `loader/downloader.ts`，复用其 UA、重试、断点续传、
 *   HTML 拦截页识别等稳定性策略；
 * - `headers` 会传给下载器（例如 DeepSkill Market 的 Bearer token /
 *   X-Client-Id）。当 `isGithub` 为 true 且存在 headers 时，下载器会
 *   自动禁用第三方 GitHub 代理，避免凭据泄露；
 * - 下载完成后交给 `core.ts` 的 `installSkillFromArchiveFile()`，与本地归档
 *   安装共享同一套解压、校验、覆盖安装与检索库写入逻辑；
 * - 临时目录无论成功/失败都会清理。
 */
export async function installSkillFromUrl(
    url: string,
    options: InstallSkillFromUrlOptions = {},
): Promise<InstalledSkill> {
    const trimmed = url.trim();
    if (!/^https?:\/\//i.test(trimmed)) {
        throwUnprocessable(`Skill URL 非法: ${url}`);
    }

    const tempDir = join(tmpdir(), `unigen-skill-install-${randomUUID()}`);
    const archivePath = join(tempDir, inferArchiveFileName(trimmed));

    await ensureDir(tempDir);
    Logger.debug(
        `[Skill] 远程安装开始: url=${JSON.stringify(trimmed)}, ` +
        `archive=${JSON.stringify(archivePath)}`,
    );

    try {
        await download({
            sources: [
                {
                    url: trimmed,
                    label: options.label ?? "skill-remote",
                },
            ],
            savePath: archivePath,
            headers: options.headers,
            signal: options.signal,
            // 远程 Skill 下载通常是 API 直链；fetch 后端最稳定。
            // 需要 aria2 的调用方可在上层直接使用 downloader。
            backend: "fetch",
            failoverOnError: false,
            rejectHtml: true,
            isGithub: isGithubUrl(trimmed),
        });

        const installed = await installSkillFromArchiveFile(archivePath, {
            signal: options.signal,
        });

        Logger.debug(
            `[Skill] 远程安装完成: id=${JSON.stringify(installed.id ?? "")}, ` +
            `dir=${JSON.stringify(installed.targetDir)}`,
        );
        return installed;
    } catch (error) {
        Logger.warn(`[Skill] 远程安装失败: ${trimmed}`, error);
        throw error;
    } finally {
        await remove(tempDir).catch((cleanupError) => {
            Logger.warn(
                `[Skill] 清理远程安装临时目录失败: ${tempDir}`,
                cleanupError,
            );
        });
    }
}
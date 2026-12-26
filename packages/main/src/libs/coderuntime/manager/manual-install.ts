// packages/main/src/libs/coderuntime/manager/manual-install.ts
//
// `install.strategy === "manual"` 的标准安装流程实现：
//   1. 用系统浏览器打开下载页；
//   2. `user_confirm` 确认用户已完成安装；
//   3. 自动探测系统可执行文件；
//   4. 探测失败时，通过 clarify 请用户输入绝对路径；
//   5. 用 handler.verifyExecutable 验证路径；失败继续询问，最多 3 次。
//
// 本文件只负责"交互 + 探测 + 验证"，状态写入 / 事件广播 / 工具注册由
// Pipeline 负责，保持职责单一。

import { acquireProject } from "$libs/project/acquire.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { user_confirm } from "$libs/utils/ui/confirm.js";
import { user_prompt } from "$libs/utils/ui/prompt.js";
import { shell } from "electron";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { EngineRuntimeHandler } from "../types.js";

const PATH_PROMPT_ATTEMPTS = 3;

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function throwAborted(engineId: string): never {
    const err = new Error(`[${engineId}] 手动安装已被取消。`);
    err.name = "AbortError";
    throw err;
}

function isHttpUrl(value: string): boolean {
    try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
        return false;
    }
}

/**
 * 打开浏览器下载页，并让用户确认是否已经完成安装。
 */
export async function openManualDownloadAndConfirm(opts: {
    engineId: string;
    displayName: string;
    url: string;
    signal?: AbortSignal;
}): Promise<boolean> {
    const { engineId, displayName, url, signal } = opts;

    if (signal?.aborted) throwAborted(engineId);
    if (!isHttpUrl(url)) {
        throwUnprocessable(
            `[${engineId}] 手动安装 URL 无效（仅支持 http/https）：${url}`,
        );
    }

    await shell.openExternal(url);

    if (signal?.aborted) throwAborted(engineId);

    const prj = acquireProject();
    return user_confirm(prj, {
        title: `安装 ${displayName}`,
        message:
            `已在默认浏览器打开 ${displayName} 下载页面：\n\n${url}\n\n` +
            `请按照页面指引下载并安装。安装完成后点击“已安装”；` +
            `如果暂时不安装，请点击“取消”。`,
        variant: "question",
        confirmLabel: "已安装",
        cancelLabel: "取消",
        markdown: false,
    });
}

async function normalizeManualPath(raw: string): Promise<string | null> {
    const trimmed = raw.trim().replace(/^["']|["']$/g, "");
    if (!trimmed) return null;
    if (!isAbsolute(trimmed)) return null;

    try {
        const stat = await fs.stat(trimmed);
        if (!stat.isFile()) return null;
        return trimmed;
    } catch {
        return null;
    }
}

export interface ManualExecutableResolution {
    executablePath: string;
    rootDir: string;
    version: string;
}

/**
 * 解析手动安装后的可执行文件路径并验证。
 *
 * 语义：
 *   - 先尝试 `handler.detectSystemExecutable()` 自动探测；
 *   - 探测失败或验证失败时，进入 clarify 询问路径（最多 3 次）；
 *   - 每次输入都必须验证通过；3 次都失败 → 抛不可处理异常。
 */
export async function resolveManualExecutable(opts: {
    engineId: string;
    displayName: string;
    handler: EngineRuntimeHandler;
    signal?: AbortSignal;
}): Promise<ManualExecutableResolution> {
    const { engineId, displayName, handler, signal } = opts;

    if (signal?.aborted) throwAborted(engineId);

    // 1) 自动探测。
    const detected = await handler.detectSystemExecutable?.();
    if (detected) {
        try {
            const version = await handler.verifyExecutable(detected, {
                signal,
            });
            Logger.log(
                `[CodeRuntime] ${engineId} 手动安装检测到系统运行时：` +
                `${detected}（${version}）`,
            );
            return {
                executablePath: detected,
                rootDir: dirname(detected),
                version,
            };
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] ${engineId} 自动检测到 ${detected}，但验证失败：` +
                `${errorMessage(error)}；转入手动输入路径。`,
            );
        }
    }

    // 2) clarify 询问路径（最多 3 次）。
    const prj = acquireProject();
    let lastError = "未提供有效路径";

    for (let attempt = 1; attempt <= PATH_PROMPT_ATTEMPTS; attempt += 1) {
        if (signal?.aborted) throwAborted(engineId);

        const question =
            attempt === 1
                ? `未自动检测到 ${displayName} 可执行文件。` +
                `请输入 ${displayName} 可执行文件的绝对路径：`
                : `路径验证失败（${lastError}）。` +
                `请重新输入 ${displayName} 可执行文件的绝对路径` +
                `（第 ${attempt}/${PATH_PROMPT_ATTEMPTS} 次）：`;

        const raw = await user_prompt(prj, question);
        if (signal?.aborted) throwAborted(engineId);

        const candidate = await normalizeManualPath(raw);
        if (!candidate) {
            lastError =
                "路径为空、不是绝对路径，或不是有效文件";
            continue;
        }

        try {
            const version = await handler.verifyExecutable(candidate, {
                signal,
            });
            Logger.log(
                `[CodeRuntime] ${engineId} 手动输入路径验证通过：` +
                `${candidate}（${version}）`,
            );
            return {
                executablePath: candidate,
                rootDir: dirname(candidate),
                version,
            };
        } catch (error) {
            lastError = errorMessage(error);
            Logger.warn(
                `[CodeRuntime] ${engineId} 手动输入路径验证失败` +
                `（${candidate}）：${lastError}`,
            );
        }
    }

    throwUnprocessable(
        `未能验证 ${displayName} 可执行文件` +
        `（已尝试 ${PATH_PROMPT_ATTEMPTS} 次）。最后错误：${lastError}`,
    );
}
// packages/main/src/libs/coderuntime/manager/pipeline.ts
//
// 安装流水线（7 步）。
//
// 步骤：
//   validate / probe / download / verifySha / extract / locate /
//   postExtract / verify
//
// 设计约定：
//   - 每个 step 接收同一个 `PipelineContext`；数据在 context 上累积；
//   - 每个 step 顶部 `throwIfAborted`，取消时抛 `AbortError`（但 catch
//     分支的取消判定仍以 `signal.aborted` 为准，不依赖错误类型）；
//   - 下载进度回调、任务进度上报、状态持久化都做防御性 try/catch（避免
//     主进程崩溃）；
//   - `#handleError` 在非取消路径上先尝试「系统运行时回退」，仅在回退也
//     失败时才写 `failed` 状态并抛不可处理异常（与旧实现保持一致）。

import { extractArchive } from "$libs/loader/archive.js";
import { download, type DownloadSource } from "$libs/loader/downloader.js";
import { sha256FileHex } from "$libs/loader/hash.js";
import { probeUrls, sortByLatency } from "$libs/loader/probe.js";
import { stableConfig } from "$libs/store/stable.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import {
    codeRuntimeDir,
    codeRuntimeDownloadDir,
} from "$libs/utils/sys/dir.js";
import {
    complete,
    fail,
    report,
} from "$libs/utils/task-progress.js";
import type {
    CodeRuntimeEngineConfig,
    CodeRuntimeEngineId,
    CodeRuntimeEngineStatus,
} from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import type { EngineRuntimeHandler } from "../types.js";
import type { ToolRegistrar } from "./registrar.js";
import type { RuntimeResolver } from "./runtime.js";
import type { SpecCache } from "./spec.js";
import type { StatusManager } from "./status.js";
import {
    DOWNLOAD_PROBE_TIMEOUT_MS,
    WINDOWS_MAX_SAFE_PATH,
    type PipelineContext,
    type RegisterToolFn,
} from "./types.js";

// ── 工具函数 ─────────────────────────────────────────────────────

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function safeReport(...args: Parameters<typeof report>): void {
    try {
        report(...args);
    } catch (error) {
        Logger.warn(`[CodeRuntime] 进度上报失败：${errorMessage(error)}`);
    }
}

function safeComplete(...args: Parameters<typeof complete>): void {
    try {
        complete(...args);
    } catch (error) {
        Logger.warn(`[CodeRuntime] 完成上报失败：${errorMessage(error)}`);
    }
}

function safeFail(...args: Parameters<typeof fail>): void {
    try {
        fail(...args);
    } catch (error) {
        Logger.warn(`[CodeRuntime] 失败上报失败：${errorMessage(error)}`);
    }
}

async function pathExists(target: string): Promise<boolean> {
    try {
        await fs.access(target);
        return true;
    } catch {
        return false;
    }
}

async function clearDir(dir: string): Promise<void> {
    if (!(await pathExists(dir))) return;
    await fs.rm(dir, { recursive: true, force: true });
}

function deriveArchiveFilename(
    url: string,
    fallbackExt: ".zip" | ".tar.gz" | ".tar.xz",
): string {
    try {
        const parsed = new URL(url);
        const last = basename(parsed.pathname);
        if (last && !/[\\/]/.test(last)) {
            const safe = last.replace(/[^a-zA-Z0-9._-]/g, "_");
            if (safe) return safe;
        }
    } catch {
        // ignore
    }
    return `archive_${Date.now()}${fallbackExt}`;
}

function buildArchiveSources(
    engineId: string,
    urls: readonly string[],
): DownloadSource[] {
    return urls.map((url, index) => ({
        url,
        label: `${engineId}#${index}`,
    }));
}

function throwIfAborted(signal: AbortSignal, engineId: string): void {
    if (!signal.aborted) return;
    const err = new Error(`[${engineId}] 安装已被取消。`);
    err.name = "AbortError";
    throw err;
}

function buildExecutablesMap(
    named: Record<string, string> | undefined,
    primaryPath: string,
    primaryName: string,
) {
    const src = named ?? {};
    const out: Record<string, string> = { ...src };
    if (!out[primaryName]) out[primaryName] = primaryPath;
    return out;
}

// ── Pipeline ────────────────────────────────────────────────────

export class Pipeline {
    constructor(
        private readonly status: StatusManager,
        private readonly specs: SpecCache,
        private readonly resolver: RuntimeResolver,
        private readonly registrar: ToolRegistrar,
    ) { }

    async run(
        engineId: string,
        handler: EngineRuntimeHandler,
        controller: AbortController,
        registerTool?: RegisterToolFn,
    ): Promise<CodeRuntimeEngineStatus> {
        const cfg = stableConfig().get("codeRuntime");
        const engineCfg: CodeRuntimeEngineConfig | undefined =
            cfg.engines?.[engineId];
        if (!engineCfg?.enabled) {
            return this.status.write(engineId, { state: "not_ready" });
        }

        const loaded = await this.specs.get(engineId);
        if (!loaded) {
            const message = `[${engineId}] 缺少工具规范；无法安装。`;
            this.status.write(engineId, {
                state: "failed",
                lastError: message,
            });
            safeFail(
                `code-runtime:${engineId}`,
                `${engineId} 运行时初始化失败。`,
                message,
            );
            return throwUnprocessable(message);
        }

        // ── 快路径：已就绪 ──
        let alreadyReady = false;
        try {
            await this.resolver.assertReady(engineId, handler);
            alreadyReady = true;
        } catch {
            // 未就绪：继续安装。
        }
        if (alreadyReady) {
            try {
                await this.registrar.register(engineId, registerTool);
            } catch (error) {
                Logger.error(
                    `[CodeRuntime] ${engineId} 已就绪，但工具注册失败：${errorMessage(error)}`,
                );
            }
            this.#emitCompleted(
                engineId,
                "verifying",
                `${engineId} 运行时已就绪。`,
            );
            return this.status.read(engineId);
        }

        const taskId = `code-runtime:${engineId}`;
        const rootDir = codeRuntimeDir(engineId as CodeRuntimeEngineId);
        const downloadDir = codeRuntimeDownloadDir(
            engineId as CodeRuntimeEngineId,
        );

        const context: PipelineContext = {
            engineId,
            spec: loaded.spec,
            engineCfg,
            handler,
            taskId,
            rootDir,
            downloadDir,
            signal: controller.signal,
            controller,
        };

        try {
            await this.#stepValidate(context);

            this.status.write(engineId, {
                state: "installing",
                installedRoot: rootDir,
                phase: "preparing",
                message: `正在准备 ${engineId} 运行时...`,
                progress: 5,
                lastError: null,
                verifiedVersion: null,
            });
            safeReport(
                taskId,
                "preparing",
                `正在准备 ${engineId} 运行时...`,
                5,
            );

            await this.#stepProbe(context);
            await this.#stepDownload(context);
            await this.#stepVerifySha(context);
            await this.#stepExtract(context);
            await this.#stepLocate(context);
            await this.#stepPostExtract(context);
            await this.#stepVerify(context);

            this.status.write(engineId, {
                state: "ready",
                installedRoot: rootDir,
                executablePath: context.executablePath ?? null,
                verifiedVersion: context.version ?? null,
                phase: null,
                message: null,
                progress: 100,
                lastError: null,
            });
            const doneStatus = this.status.read(engineId);

            try {
                await this.registrar.register(engineId, registerTool);
            } catch (error) {
                Logger.error(
                    `[CodeRuntime] ${engineId} 安装成功，但工具注册失败：${errorMessage(error)}`,
                );
            }

            safeComplete(taskId, `${engineId} 运行时已就绪。`);
            return doneStatus;
        } catch (error) {
            return this.#handleError(context, error, registerTool);
        } finally {
            this.status.resetProgressThrottle(engineId);
        }
    }

    // ── 各阶段 ──────────────────────────────────────────────────

    /** 前置校验：确认来源存在、检查 Windows 长路径；先于任何副作用。 */
    async #stepValidate(context: PipelineContext): Promise<void> {
        const { engineId, handler, engineCfg, rootDir } = context;
        const defaultUrls = handler.getDefaultArchiveUrls(
            process.platform,
            process.arch,
        );
        const urls: string[] = engineCfg.archiveUrl
            ? [engineCfg.archiveUrl]
            : (defaultUrls ?? []);

        if (urls.length === 0) {
            const message =
                handler.getMissingRuntimeMessage?.() ??
                `工具 [${engineId}] 在当前平台（${process.platform}-${process.arch}）` +
                `没有内置下载源，请配置 codeRuntime.engines.${engineId}.archiveUrl。`;
            throw new Error(message);
        }

        this.#checkWindowsPathLength(rootDir, engineId);
    }

    /** 候选源测速 + 排序；存到 context.orderedUrls。 */
    async #stepProbe(context: PipelineContext): Promise<void> {
        const { engineId, handler, engineCfg, taskId, signal } = context;
        const defaultUrls = handler.getDefaultArchiveUrls(
            process.platform,
            process.arch,
        );
        const urls: string[] = engineCfg.archiveUrl
            ? [engineCfg.archiveUrl]
            : (defaultUrls ?? []);

        const message = `正在测速并选择 ${engineId} 下载源...`;
        this.status.persistProgress(
            engineId,
            "downloading",
            message,
            8,
            true,
        );
        safeReport(taskId, "downloading", message, 8);

        let orderedUrls = [...urls];
        if (urls.length > 1) {
            try {
                const probed = await probeUrls(urls, {
                    timeoutMs: DOWNLOAD_PROBE_TIMEOUT_MS,
                    signal,
                });
                const sorted = sortByLatency(probed);
                const reachable = sorted.filter(
                    (r) => r.reachable && Boolean(r.url),
                ).length;
                const sortedUrls = sorted.map((r) => r.url);
                if (sortedUrls.length > 0) orderedUrls = sortedUrls;
                if (reachable === 0) {
                    Logger.warn(
                        `[CodeRuntime] ${engineId} 候选下载源测速均不可达，保留全部源按配置顺序尝试。`,
                    );
                } else if (reachable < sorted.length) {
                    Logger.warn(
                        `[CodeRuntime] ${engineId} 候选下载源 ${reachable}/${sorted.length} 可达；不可达源保留在末尾作为兜底。`,
                    );
                }
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] ${engineId} 下载源测速失败：${errorMessage(error)}；按配置顺序尝试。`,
                );
            }
        }
        if (orderedUrls.length === 0) {
            throw new Error(`[${engineId}] 没有可用的下载源。`);
        }
        context.orderedUrls = orderedUrls;
    }

    /** 多源 failover 下载；结果存到 context.savePath。 */
    async #stepDownload(context: PipelineContext): Promise<void> {
        const {
            engineId,
            handler,
            downloadDir,
            taskId,
            signal,
            orderedUrls,
        } = context;
        if (!orderedUrls || orderedUrls.length === 0) {
            throw new Error(
                `[${engineId}] 内部状态：download 阶段缺少 URL。`,
            );
        }

        throwIfAborted(signal, engineId);
        await fs.mkdir(downloadDir, { recursive: true });

        const message = `正在下载 ${engineId} 运行时...`;
        this.status.persistProgress(
            engineId,
            "downloading",
            message,
            10,
            true,
        );
        safeReport(taskId, "downloading", message, 10);

        const ext: ".zip" | ".tar.gz" | ".tar.xz" =
            process.platform === "win32" ? ".zip" : ".tar.gz";
        const savePath = join(
            downloadDir,
            deriveArchiveFilename(orderedUrls[0]!, ext),
        );

        const sources = buildArchiveSources(engineId, orderedUrls);
        let usedSourceLabel: string | undefined;

        await download({
            sources,
            savePath,
            skipExisting: true,
            parallelStreams: 3,
            isGithub: handler.isGithubArchive === true,
            signal,
            onSourceChange: (source) => {
                usedSourceLabel = source.label;
            },
            onProgress: (snap) => {
                try {
                    const percent = snap?.percent;
                    if (
                        typeof percent !== "number" ||
                        !Number.isFinite(percent) ||
                        percent <= 0
                    ) {
                        return;
                    }
                    const clamped = Math.max(0, Math.min(100, percent));
                    const progress = 10 + Math.round(clamped * 0.45);
                    const msg = `正在下载 ${engineId} ${clamped.toFixed(1)}%`;
                    this.status.persistProgress(
                        engineId,
                        "downloading",
                        msg,
                        progress,
                    );
                    safeReport(taskId, "downloading", msg, progress);
                } catch (error) {
                    Logger.warn(
                        `[CodeRuntime] ${engineId} 下载进度回调异常：${errorMessage(error)}`,
                    );
                }
            },
        });
        if (usedSourceLabel) {
            Logger.log(
                `[CodeRuntime] ${engineId} 归档下载源：${usedSourceLabel}`,
            );
        }
        context.savePath = savePath;
    }

    /** SHA256 校验；不匹配则删除归档并抛错。 */
    async #stepVerifySha(context: PipelineContext): Promise<void> {
        const { engineId, handler, engineCfg, savePath, taskId, signal } =
            context;
        if (!savePath) {
            throw new Error(`[${engineId}] 内部状态：缺少归档路径。`);
        }

        throwIfAborted(signal, engineId);
        const expectedSha =
            engineCfg.archiveSha256?.toLowerCase() ??
            (!engineCfg.archiveUrl
                ? handler
                    .getExpectedSha256?.(process.platform, process.arch)
                    ?.toLowerCase()
                : undefined);

        if (!expectedSha) return;

        const message = `正在校验 ${engineId} 归档...`;
        this.status.persistProgress(
            engineId,
            "verifying",
            message,
            55,
            true,
        );
        safeReport(taskId, "verifying", message, 55);

        const actual = await sha256FileHex(savePath, { signal });
        if (actual !== expectedSha) {
            await fs.unlink(savePath).catch(() => undefined);
            throw new Error(
                `[${engineId}] 归档 SHA256 不匹配：期望 ${expectedSha}，实际 ${actual}。` +
                `已删除损坏归档，下次将重新下载。`,
            );
        }
    }

    /** 解压（stripPrefix / allowSymlinks 由 spec 决定）。 */
    async #stepExtract(context: PipelineContext): Promise<void> {
        const {
            engineId,
            handler,
            engineCfg,
            savePath,
            rootDir,
            taskId,
            signal,
        } = context;
        if (!savePath) {
            throw new Error(`[${engineId}] 内部状态：缺少归档路径。`);
        }

        throwIfAborted(signal, engineId);
        const message = `正在解压 ${engineId} 运行时...`;
        this.status.persistProgress(
            engineId,
            "extracting",
            message,
            60,
            true,
        );
        safeReport(taskId, "extracting", message, 60);

        await clearDir(rootDir);
        const stripPrefix =
            engineCfg.extractStripPrefix ??
            handler.getDefaultExtractStripPrefix?.(
                process.platform,
                process.arch,
            ) ??
            "";
        const allowSymlinks =
            handler.getExtractAllowSymlinks?.(
                process.platform,
                process.arch,
            ) ?? false;
        await extractArchive({
            archivePath: savePath,
            targetDir: rootDir,
            stripPrefix,
            allowSymlinks,
            signal,
        });
    }

    /** 定位全部 executable；结果存到 context.executables / .executablePath。 */
    async #stepLocate(context: PipelineContext): Promise<void> {
        const { engineId, handler, spec, rootDir, signal } = context;
        throwIfAborted(signal, engineId);

        const primaryName = spec.install.primaryExecutable;
        let executables: Record<string, string> = {};

        if (handler.locateExecutables) {
            executables = await handler.locateExecutables({
                rootDir,
                signal,
            });
        } else {
            const rel = handler.getDefaultExecutableRelativePath(
                process.platform,
            );
            if (rel) {
                const p = join(rootDir, rel);
                if (await pathExists(p)) executables[primaryName] = p;
            }
        }

        // 兜底：无 locateExecutables 但主入口存在。
        if (!executables[primaryName]) {
            const rel = handler.getDefaultExecutableRelativePath(
                process.platform,
            );
            if (rel) {
                const p = join(rootDir, rel);
                if (await pathExists(p)) executables[primaryName] = p;
            }
        }

        if (!executables[primaryName]) {
            throw new Error(
                `[${engineId}] 解压后未找到主可执行文件（primaryExecutable=${primaryName}）。` +
                `extractStripPrefix / locateExecutables 可能不正确。`,
            );
        }

        context.executables = buildExecutablesMap(
            executables,
            executables[primaryName]!,
            primaryName,
        );
        context.executablePath = executables[primaryName];
    }

    /** 后处理钩子（nodejs 符号链接 / msys2 镜像 / uv python install）。 */
    async #stepPostExtract(context: PipelineContext): Promise<void> {
        const {
            engineId,
            handler,
            engineCfg,
            rootDir,
            executablePath,
            executables,
            downloadDir,
            taskId,
            signal,
        } = context;
        if (!executablePath || !executables) {
            throw new Error(`[${engineId}] 内部状态：locate 阶段未完成。`);
        }
        throwIfAborted(signal, engineId);

        if (!handler.applyPostExtract) return;

        const message = `正在初始化 ${engineId} 环境...`;
        this.status.persistProgress(
            engineId,
            "post-processing",
            message,
            75,
            true,
        );
        safeReport(taskId, "post-processing", message, 75);

        await handler.applyPostExtract({
            rootDir,
            executablePath,
            executables,
            downloadDir,
            engineConfig: engineCfg,
            signal,
        });
    }

    /** 验证主可执行文件。 */
    async #stepVerify(context: PipelineContext): Promise<void> {
        const { engineId, handler, executablePath, taskId, signal } =
            context;
        if (!executablePath) {
            throw new Error(`[${engineId}] 内部状态：locate 阶段未完成。`);
        }
        throwIfAborted(signal, engineId);

        const message = `正在验证 ${engineId} 运行时...`;
        this.status.persistProgress(
            engineId,
            "verifying",
            message,
            88,
            true,
        );
        safeReport(taskId, "verifying", message, 88);

        const version = await handler.verifyExecutable(executablePath, {
            signal,
        });
        Logger.log(`[CodeRuntime] ${engineId} 就绪：${version}`);
        context.version = version;
    }

    // ── 错误收敛 ────────────────────────────────────────────────

    async #handleError(
        context: PipelineContext,
        error: unknown,
        registerTool?: RegisterToolFn,
    ): Promise<CodeRuntimeEngineStatus> {
        const {
            engineId,
            handler,
            rootDir,
            downloadDir,
            signal,
            taskId,
        } = context;

        // ── 取消路径 ──
        if (signal.aborted) {
            Logger.log(`[CodeRuntime] ${engineId} 安装已被取消。`);
            await clearDir(downloadDir).catch((err: unknown) => {
                Logger.warn(
                    `[CodeRuntime] 清理 ${engineId} 取消安装下载残留失败：${errorMessage(err)}`,
                );
            });
            await clearDir(rootDir).catch((err: unknown) => {
                Logger.warn(
                    `[CodeRuntime] 清理 ${engineId} 取消安装解压残留失败：${errorMessage(err)}`,
                );
            });
            this.status.write(engineId, {
                state: "not_ready",
                installedRoot: null,
                executablePath: null,
                lastError: null,
                phase: null,
                message: null,
                progress: null,
                verifiedVersion: null,
            });
            safeFail(
                taskId,
                `${engineId} 安装已取消。`,
                "用户取消了安装。",
            );
            return this.status.read(engineId);
        }

        const originalMessage = errorMessage(error);
        Logger.error(
            `[CodeRuntime] ${engineId} 初始化失败：${originalMessage}`,
        );

        // ── 回退系统运行时 ──
        let fallbackError: string | undefined;
        try {
            const systemRuntime = await this.resolver.resolveSystem(
                engineId,
                handler,
                signal,
            );
            if (systemRuntime) {
                try {
                    await this.registrar.register(engineId, registerTool);
                } catch (registerError) {
                    Logger.error(
                        `[CodeRuntime] ${engineId} 已回退到系统运行时，但工具注册失败：${errorMessage(registerError)}`,
                    );
                }
                this.#emitCompleted(
                    engineId,
                    "verifying",
                    `${engineId} 已回退到系统已安装的运行时。`,
                );
                return this.status.read(engineId);
            }
        } catch (fallbackException) {
            fallbackError = errorMessage(fallbackException);
            Logger.error(
                `[CodeRuntime] ${engineId} 回退系统运行时失败：${fallbackError}`,
            );
        }

        // ── 收敛 failed ──
        const hint = handler.getMissingRuntimeMessage?.();
        const message = [
            originalMessage,
            fallbackError
                ? `回退系统运行时失败：${fallbackError}`
                : undefined,
            hint,
        ]
            .filter((part): part is string => Boolean(part))
            .join("\n");

        this.status.write(engineId, {
            state: "failed",
            installedRoot: rootDir,
            executablePath: null,
            lastError: message,
        });
        safeFail(taskId, `${engineId} 运行时初始化失败。`, message);
        return throwUnprocessable(message);
    }

    // ── 内部工具 ────────────────────────────────────────────────

    #checkWindowsPathLength(rootDir: string, engineId: string): void {
        if (process.platform !== "win32") return;
        if (rootDir.length <= WINDOWS_MAX_SAFE_PATH) return;

        Logger.warn(
            `[CodeRuntime] ${engineId} 安装路径较长（${rootDir.length} 字符），` +
            `可能触及 Windows MAX_PATH 限制（260）。建议将应用数据目录调整到更短路径。` +
            `路径：${rootDir}`,
        );

        const warningMessage =
            `${engineId} 安装路径较长（${rootDir.length} 字符），` +
            `可能触及 Windows 路径长度限制。若安装失败，请将应用数据目录调整到更短路径。`;
        safeReport(
            `code-runtime:${engineId}`,
            "preparing",
            warningMessage,
            5,
            [
                {
                    id: `code-runtime.${engineId}.long-path`,
                    level: "warn",
                    code: "code-runtime.long-path",
                    message: warningMessage,
                    detail: rootDir,
                    timestamp: Date.now(),
                },
            ],
        );
    }

    #emitCompleted(engineId: string, phase: string, message: string): void {
        const taskId = `code-runtime:${engineId}`;
        safeReport(taskId, phase, message, 100);
        safeComplete(taskId, message);
    }
}
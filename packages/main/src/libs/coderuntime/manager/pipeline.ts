// packages/main/src/libs/coderuntime/manager/pipeline.ts
//
// 安装流水线（7 步 + 安装器分支 + manual 分支）。
//
// 步骤：
//   validate → manual（浏览器下载 + confirm + 路径验证）
//            或 probe / download / verifySha → (installer | extract / locate / postExtract) / verify
//
// 设计约定：
//   - 每个 step 接收同一个 `PipelineContext`；数据在 context 上累积；
//   - 每个 step 顶部 `throwIfAborted`，取消时抛 `AbortError`（但 catch
//     分支的取消判定仍以 `signal.aborted` 为准，不依赖错误类型）；
//   - 下载进度回调、任务进度上报、状态持久化都做防御性 try/catch（避免
//     主进程崩溃）；
//   - `#handleError` 在非取消路径上先尝试「系统运行时回退」，仅在回退也
//     失败时才写 `failed` 状态并抛不可处理异常（与旧实现保持一致）。
//
// 【安装器分支】
//   Windows GIMP 等只提供 setup.exe 的工具：下载后直接运行安装器（显示
//   用户界面），等待用户完成后由 handler.runInstaller 探测实际安装路径。
//   这分支跳过 extract / locate / postExtract，并把 installedRoot 写为
//   安装器返回的真实目录（通常是 Program Files 下的路径）。
//
// 【manual 分支】
//   Godot 等需要用户自行下载安装的工具：打开浏览器下载页 → confirm →
//   自动探测 / clarify 询问可执行文件路径 → verify → 持久化。

import { extractArchive } from "$libs/loader/archive.js";
import { download, type DownloadSource } from "$libs/loader/downloader.js";
import { sha256FileHex } from "$libs/loader/hash.js";
import { probeUrls, sortByLatency } from "$libs/loader/probe.js";
import { stableConfig } from "$libs/store/stable.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { evtbus } from "$libs/utils/evtbus.js";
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
import type { EngineRuntimeHandler, RegisterToolFn } from "../types.js";
import {
    openManualDownloadAndConfirm,
    resolveManualExecutable,
} from "./manual-install.js";
import type { ToolRegistrar } from "./registrar.js";
import type { RuntimeResolver } from "./runtime.js";
import type { SpecCache } from "./spec.js";
import type { StatusManager } from "./status.js";
import {
    DOWNLOAD_PROBE_TIMEOUT_MS,
    EXTRACT_HEARTBEAT_IDLE_MS,
    EXTRACT_HEARTBEAT_INTERVAL_MS,
    EXTRACT_HEARTBEAT_STEP,
    EXTRACT_PROGRESS_BASE,
    EXTRACT_PROGRESS_BYTES_PER_TICK,
    EXTRACT_PROGRESS_CAP,
    POST_EXTRACT_EXPECTED_MS,
    POST_EXTRACT_HEARTBEAT_INTERVAL_MS,
    POST_EXTRACT_PROGRESS_BASE,
    POST_EXTRACT_PROGRESS_CAP,
    WINDOWS_MAX_SAFE_PATH,
    type PipelineContext,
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

function roundProgress(value: number): number {
    return Math.round(value * 10) / 10;
}

interface ExtractProgressTracker {
    addBytes(bytes: number): void;
    flush(force?: boolean): void;
    stop(): void;
}

function startExtractProgressTracker(
    status: StatusManager,
    engineId: string,
    taskId: string,
): ExtractProgressTracker {
    let totalBytes = 0;
    let lastReported = EXTRACT_PROGRESS_BASE;
    let lastEntryAt = Date.now();

    const computeBytesPercent = (): number => {
        const ticks = Math.floor(
            totalBytes / EXTRACT_PROGRESS_BYTES_PER_TICK,
        );
        const raw = EXTRACT_PROGRESS_BASE + ticks;
        return Math.min(EXTRACT_PROGRESS_CAP, raw);
    };

    const flush = (): void => {
        const fromBytes = computeBytesPercent();
        const next = roundProgress(
            Math.min(EXTRACT_PROGRESS_CAP, Math.max(lastReported, fromBytes)),
        );
        if (next > lastReported) {
            lastReported = next;
        }
        status.persistProgress(
            engineId,
            "extracting",
            `正在解压 ${engineId} ${lastReported.toFixed(1)}%`,
            lastReported,
        );
        safeReport(
            taskId,
            "extracting",
            `正在解压 ${engineId} ${lastReported.toFixed(1)}%`,
            lastReported,
        );
    };

    const heartbeat = setInterval(() => {
        const idleMs = Date.now() - lastEntryAt;
        if (idleMs >= EXTRACT_HEARTBEAT_IDLE_MS) {
            const next = Math.min(
                EXTRACT_PROGRESS_CAP,
                lastReported + EXTRACT_HEARTBEAT_STEP,
            );
            if (next > lastReported) {
                lastReported = roundProgress(next);
                status.persistProgress(
                    engineId,
                    "extracting",
                    `正在解压 ${engineId} ${lastReported.toFixed(1)}%`,
                    lastReported,
                );
                safeReport(
                    taskId,
                    "extracting",
                    `正在解压 ${engineId} ${lastReported.toFixed(1)}%`,
                    lastReported,
                );
            }
        }
    }, EXTRACT_HEARTBEAT_INTERVAL_MS);

    return {
        addBytes(bytes) {
            if (!Number.isFinite(bytes) || bytes <= 0) return;
            totalBytes += bytes;
            lastEntryAt = Date.now();
            flush();
        },
        flush(force = false) {
            if (force) {
                flush();
                return;
            }
            flush();
        },
        stop() {
            clearInterval(heartbeat);
        },
    };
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
            this.#emitFailed(engineId, message);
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
            this.#emitReady(engineId);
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

            if (context.spec.install.strategy === "manual") {
                return await this.#runManualInstall(context, registerTool);
            }

            await this.#stepProbe(context);
            await this.#stepDownload(context);
            await this.#stepVerifySha(context);

            if (handler.runInstaller) {
                const savePath = context.savePath;
                if (!savePath) {
                    throw new Error(
                        `[${engineId}] 内部状态：安装器阶段缺少下载文件路径。`,
                    );
                }
                const installerMessage =
                    `即将启动 ${engineId} 安装程序，请在弹出窗口中按向导完成安装；` +
                    `安装完成后会自动检测并持久化可执行文件路径。`;
                this.status.persistProgress(
                    engineId,
                    "installing",
                    installerMessage,
                    EXTRACT_PROGRESS_BASE,
                    true,
                );
                safeReport(
                    taskId,
                    "installing",
                    installerMessage,
                    EXTRACT_PROGRESS_BASE,
                );
                const installed = await handler.runInstaller({
                    savePath,
                    downloadDir,
                    rootDir,
                    engineConfig: engineCfg,
                    signal: controller.signal,
                });
                context.executablePath = installed.executablePath;
                context.executables = installed.executables;
                context.installedRoot = installed.rootDir;
                const detectedMessage =
                    `已检测到 ${engineId} 可执行文件：${installed.executablePath}`;
                this.status.persistProgress(
                    engineId,
                    "verifying",
                    detectedMessage,
                    EXTRACT_PROGRESS_CAP,
                    true,
                );
                safeReport(
                    taskId,
                    "verifying",
                    detectedMessage,
                    EXTRACT_PROGRESS_CAP,
                );
            } else {
                await this.#stepExtract(context);
                await this.#stepLocate(context);
                await this.#stepPostExtract(context);
            }
            await this.#stepVerify(context);

            this.status.write(engineId, {
                state: "ready",
                installedRoot: context.installedRoot ?? rootDir,
                executablePath: context.executablePath ?? null,
                verifiedVersion: context.version ?? null,
                phase: null,
                message: null,
                progress: 100,
                lastError: null,
            });
            const doneStatus = this.status.read(engineId);
            this.#emitReady(engineId);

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

    // ── manual 策略 ────────────────────────────────────────────

    async #runManualInstall(
        context: PipelineContext,
        registerTool?: RegisterToolFn,
    ): Promise<CodeRuntimeEngineStatus> {
        const {
            engineId,
            spec,
            handler,
            taskId,
            signal,
            manualDownloadUrl,
        } = context;
        if (!manualDownloadUrl) {
            throw new Error(
                `[${engineId}] 内部状态：manual 模式缺少下载页 URL。`,
            );
        }

        const preparingMessage =
            `即将打开 ${spec.name} 下载页，请按页面指引下载并安装...`;
        this.status.persistProgress(
            engineId,
            "preparing",
            preparingMessage,
            10,
            true,
        );
        safeReport(taskId, "preparing", preparingMessage, 10);

        const confirmed = await openManualDownloadAndConfirm({
            engineId,
            displayName: spec.name,
            url: manualDownloadUrl,
            signal,
        });

        if (signal.aborted) {
            const err = new Error(`[${engineId}] 安装已被取消。`);
            err.name = "AbortError";
            throw err;
        }

        if (!confirmed) {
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
            this.#emitCanceled(engineId, "用户取消手动安装。");
            safeFail(
                taskId,
                `${engineId} 安装已取消。`,
                "用户取消了手动安装。",
            );
            return this.status.read(engineId);
        }

        const detectingMessage =
            `请完成 ${spec.name} 安装；正在检测可执行文件...`;
        this.status.persistProgress(
            engineId,
            "verifying",
            detectingMessage,
            40,
            true,
        );
        safeReport(taskId, "verifying", detectingMessage, 40);

        const resolved = await resolveManualExecutable({
            engineId,
            displayName: spec.name,
            handler,
            signal,
        });

        this.status.write(engineId, {
            state: "ready",
            installedRoot: resolved.rootDir,
            executablePath: resolved.executablePath,
            verifiedVersion: resolved.version,
            phase: null,
            message: null,
            progress: 100,
            lastError: null,
        });
        const doneStatus = this.status.read(engineId);
        this.#emitReady(engineId);

        try {
            await this.registrar.register(engineId, registerTool);
        } catch (error) {
            Logger.error(
                `[CodeRuntime] ${engineId} 手动安装成功，但工具注册失败：${errorMessage(error)}`,
            );
        }

        safeComplete(taskId, `${engineId} 运行时已就绪。`);
        return doneStatus;
    }

    // ── 各阶段 ──────────────────────────────────────────────────

    /** 前置校验：确认来源存在、检查 Windows 长路径；先于任何副作用。 */
    async #stepValidate(context: PipelineContext): Promise<void> {
        const { engineId, handler, engineCfg, rootDir } = context;

        if (context.spec.install.strategy === "manual") {
            const url = handler.getManualDownloadUrl?.(
                process.platform,
                process.arch,
            );
            if (!url) {
                throw new Error(
                    `[${engineId}] manual 策略缺少当前平台/地区的下载页 URL。`,
                );
            }
            context.manualDownloadUrl = url;
            return;
        }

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

        const isChina = stableConfig().get("isChina") === true;

        if (urls.length > 1) {
            if (isChina) {
                try {
                    const probed = await probeUrls(urls, {
                        timeoutMs: DOWNLOAD_PROBE_TIMEOUT_MS,
                        signal,
                    });
                    const reachableCount = probed.filter(
                        (r) => r.reachable && Boolean(r.url),
                    ).length;
                    if (reachableCount === 0) {
                        Logger.warn(
                            `[CodeRuntime] ${engineId} 候选下载源测速均不可达；` +
                            `isChina=true 时保留配置顺序（国内镜像优先）直接尝试。` +
                            `若下载失败请检查网络或镜像可达性。`,
                        );
                    } else if (reachableCount < probed.length) {
                        Logger.warn(
                            `[CodeRuntime] ${engineId} 候选下载源 ` +
                            `${reachableCount}/${probed.length} 可达；` +
                            `isChina=true 时保留配置顺序（不按延迟重排 —— ` +
                            `GitHub 等国外源即便可达/低延迟也避免前置）。`,
                        );
                    }
                } catch (error) {
                    Logger.warn(
                        `[CodeRuntime] ${engineId} 下载源测速失败：${errorMessage(error)}；` +
                        `isChina=true 时保留配置顺序直接尝试。`,
                    );
                }
            } else {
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
        }
        if (orderedUrls.length === 0) {
            throw new Error(`[${engineId}] 没有可用的下载源。`);
        }

        Logger.log(
            `[CodeRuntime] ${engineId} 下载源顺序（isChina=${isChina}）：` +
            orderedUrls
                .map((u, i) => `#${i}=${u}`)
                .join("  "),
        );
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

        // ── 中国区下载策略（两段式）─────────────────────────────
        //
        // 【历史踩坑】
        //   原始实现：`download({ sources: orderedUrls, isGithub: handler.isGithubArchive })`。
        //   - isChina=true 时 `orderedUrls` 已经按「中国镜像在前，官方源在后」
        //     排好（如 python：`[mirrors.ustc.edu.cn/.../uv/..., github.com/...]`）。
        //   - 但 `isGithub=true` 会让 downloader 把 github URL 展开成一批
        //     gh-proxy 代理源并**前置**到源列表头部（实测日志：
        //     `[Downloader] fetch 尝试源 1/18：python#1 | gh-proxy.com` —
        //     首位是 gh-proxy 而非中国镜像）。
        //   → 用户投诉：「为什么走 gh-proxy 而不是国内镜像？」
        //
        //   上一轮修复（错误）：isChina + 首源非 github 时把 `isGithub` 置
        //   false，想要「只用中国源」。结果：
        //   - 当前 USTC 上的 uv 0.13.9 URL 404；
        //   - github 直连在国内网络 fetch failed；
        //   - 又没 gh-proxy 兜底 → 整个下载失败。
        //   → 用户投诉：「为什么走直连了？」
        //
        // 【本轮的解法：两段式】
        //   isChina 且两类源都有时：
        //     pass 1：只试「非 github 源」（中国镜像），isGithub=false（不
        //             展开代理）—— 404 会快速失败，不做无谓重试；
        //     pass 2：只试「github 源」，isGithub=handler.isGithubArchive
        //             → 沿用 downloader 的 gh-proxy 展开兜底。
        //   这样「中国镜像优先」与「gh-proxy 兜底」两个诉求都满足。
        //
        //   其它情况（isChina=false / 没有一类源）跟历史一致：单 pass。
        const isChina = stableConfig().get("isChina") === true;

        const isGithubUrl = (url: string): boolean => {
            try {
                const host = new URL(url).hostname.toLowerCase();
                return host === "github.com" || host.endsWith(".github.com");
            } catch {
                return false;
            }
        };

        const nonGithubUrls = orderedUrls.filter((u) => !isGithubUrl(u));
        const githubUrls = orderedUrls.filter((u) => isGithubUrl(u));
        const twoPass =
            isChina && nonGithubUrls.length > 0 && githubUrls.length > 0;

        let usedSourceLabel: string | undefined;

        // 进度回调（pass 1 / pass 2 / 单 pass 三个分支共用，避免三份重复）。
        const onProgress = (snap: unknown): void => {
            try {
                const percent = (
                    snap as { percent?: number } | undefined
                )?.percent;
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
        };

        if (twoPass) {
            // ── pass 1：中国镜像（isGithub=false，不展开 gh-proxy）──
            const pass1Sources = buildArchiveSources(
                engineId,
                nonGithubUrls,
            );
            try {
                await download({
                    sources: pass1Sources,
                    savePath,
                    skipExisting: true,
                    parallelStreams: 3,
                    isGithub: false,
                    signal,
                    onSourceChange: (source) => {
                        usedSourceLabel = source.label;
                    },
                    onProgress,
                });
                context.savePath = savePath;
                if (usedSourceLabel) {
                    Logger.log(
                        `[CodeRuntime] ${engineId} 归档下载源` +
                        `（pass 1 中国镜像）：${usedSourceLabel}`,
                    );
                }
                return;
            } catch (error) {
                if (signal.aborted) throw error;
                Logger.warn(
                    `[CodeRuntime] ${engineId} pass 1（中国镜像）失败：` +
                    `${errorMessage(error)}；进入 pass 2（github + gh-proxy 兜底）。`,
                );
            }

            // ── pass 2：github 源 + gh-proxy（由 handler.isGithubArchive 展开）──
            const pass2Sources = buildArchiveSources(
                engineId,
                githubUrls,
            );
            usedSourceLabel = undefined;
            await download({
                sources: pass2Sources,
                savePath,
                skipExisting: true,
                parallelStreams: 3,
                isGithub: handler.isGithubArchive === true,
                signal,
                onSourceChange: (source) => {
                    usedSourceLabel = source.label;
                },
                onProgress,
            });
            context.savePath = savePath;
            if (usedSourceLabel) {
                Logger.log(
                    `[CodeRuntime] ${engineId} 归档下载源` +
                    `（pass 2 github 经 gh-proxy 兜底）：${usedSourceLabel}`,
                );
            }
            return;
        }

        // ── 单 pass：isChina=false / 只有一类源 / 非 github 归档 ──
        const sources = buildArchiveSources(engineId, orderedUrls);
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
            onProgress,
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
            EXTRACT_PROGRESS_BASE,
            true,
        );
        safeReport(
            taskId,
            "extracting",
            message,
            EXTRACT_PROGRESS_BASE,
        );

        await clearDir(rootDir);

        // ── AppImage / 单文件可执行（GIMP Linux） ──
        // AppImage 不是归档，不能交给 extractArchive；复制到 rootDir 并 chmod。
        const archiveName = basename(savePath);
        if (archiveName.toLowerCase().endsWith(".appimage")) {
            await fs.mkdir(rootDir, { recursive: true });
            const dest = join(rootDir, archiveName);
            await fs.copyFile(savePath, dest);
            await fs.chmod(dest, 0o755);
            const readyMessage = `${engineId} AppImage 已准备完成。`;
            this.status.persistProgress(
                engineId,
                "extracting",
                readyMessage,
                EXTRACT_PROGRESS_CAP,
                true,
            );
            safeReport(
                taskId,
                "extracting",
                readyMessage,
                EXTRACT_PROGRESS_CAP,
            );
            return;
        }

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

        const tracker = startExtractProgressTracker(
            this.status,
            engineId,
            taskId,
        );
        try {
            await extractArchive({
                archivePath: savePath,
                targetDir: rootDir,
                stripPrefix,
                allowSymlinks,
                signal,
                onEntry: (_relativePath, bytes) => {
                    tracker.addBytes(typeof bytes === "number" ? bytes : 0);
                },
            });
        } finally {
            tracker.stop();
            tracker.flush(true);
        }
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
            // ── 诊断：列举 rootDir 实际内容，帮助"一次 log 定位"到底是
            //    解压失败 / stripPrefix 不对 / locate 逻辑错 ──
            let rootDirEntries: string[] = [];
            try {
                rootDirEntries = await fs.readdir(rootDir);
            } catch (readErr) {
                Logger.warn(
                    `[CodeRuntime] ${engineId} 读取 rootDir="${rootDir}" 内容失败：` +
                    `${errorMessage(readErr)}`,
                );
            }
            const listed =
                rootDirEntries.length === 0
                    ? "（空）"
                    : `[${rootDirEntries.length}] ` +
                    `${rootDirEntries.slice(0, 40).join(", ")}` +
                    (rootDirEntries.length > 40
                        ? `, …（共 ${rootDirEntries.length} 项）`
                        : "");
            throw new Error(
                `[${engineId}] 解压后未找到主可执行文件（primaryExecutable=${primaryName}）。` +
                `extractStripPrefix / locateExecutables 可能不正确。` +
                `rootDir="${rootDir}"，实际内容：${listed}`,
            );
        }

        context.executables = buildExecutablesMap(
            executables,
            executables[primaryName]!,
            primaryName,
        );
        context.executablePath = executables[primaryName];
    }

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
            POST_EXTRACT_PROGRESS_BASE,
            true,
        );
        safeReport(
            taskId,
            "post-processing",
            message,
            POST_EXTRACT_PROGRESS_BASE,
        );

        const startAt = Date.now();
        const range = Math.max(
            0,
            POST_EXTRACT_PROGRESS_CAP - POST_EXTRACT_PROGRESS_BASE,
        );
        const heartbeat = setInterval(() => {
            try {
                const elapsed = Date.now() - startAt;
                const ratio = Math.min(
                    1,
                    elapsed / Math.max(1, POST_EXTRACT_EXPECTED_MS),
                );
                const next = roundProgress(
                    POST_EXTRACT_PROGRESS_BASE + range * ratio,
                );
                if (next > POST_EXTRACT_PROGRESS_CAP) return;
                const msg = `正在初始化 ${engineId} 环境... ${next.toFixed(1)}%`;
                this.status.persistProgress(
                    engineId,
                    "post-processing",
                    msg,
                    next,
                );
                safeReport(taskId, "post-processing", msg, next);
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] ${engineId} 后处理心跳异常：${errorMessage(error)}`,
                );
            }
        }, POST_EXTRACT_HEARTBEAT_INTERVAL_MS);

        try {
            await handler.applyPostExtract({
                rootDir,
                executablePath,
                executables,
                downloadDir,
                engineConfig: engineCfg,
                signal,
            });
        } finally {
            clearInterval(heartbeat);
            try {
                this.status.persistProgress(
                    engineId,
                    "post-processing",
                    `${engineId} 环境初始化完成。`,
                    POST_EXTRACT_PROGRESS_CAP,
                    true,
                );
                safeReport(
                    taskId,
                    "post-processing",
                    `${engineId} 环境初始化完成。`,
                    POST_EXTRACT_PROGRESS_CAP,
                );
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] ${engineId} 后处理收尾上报失败：${errorMessage(error)}`,
                );
            }
        }
    }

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
            94,
            true,
        );
        safeReport(taskId, "verifying", message, 94);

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
            this.#emitCanceled(engineId, "安装已取消。");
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
                this.#emitReady(engineId);
                return this.status.read(engineId);
            }
        } catch (fallbackException) {
            fallbackError = errorMessage(fallbackException);
            Logger.error(
                `[CodeRuntime] ${engineId} 回退系统运行时失败：${fallbackError}`,
            );
        }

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
        this.#emitFailed(engineId, message);
        safeFail(taskId, `${engineId} 运行时初始化失败。`, message);
        return throwUnprocessable(message);
    }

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

    #emitReady(engineId: string): void {
        try {
            const status = this.status.read(engineId);
            evtbus.emit("code-runtime:ready", {
                engineId,
                executablePath: status.executablePath ?? "",
                verifiedVersion: status.verifiedVersion,
            });
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 广播 code-runtime:ready 失败：${errorMessage(error)}`,
            );
        }
    }

    #emitFailed(engineId: string, message: string): void {
        try {
            evtbus.emit("code-runtime:failed", {
                engineId,
                message,
            });
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 广播 code-runtime:failed 失败：${errorMessage(error)}`,
            );
        }
    }

    #emitCanceled(engineId: string, reason: string): void {
        try {
            evtbus.emit("code-runtime:canceled", {
                engineId,
                reason,
            });
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 广播 code-runtime:canceled 失败：${errorMessage(error)}`,
            );
        }
    }
}
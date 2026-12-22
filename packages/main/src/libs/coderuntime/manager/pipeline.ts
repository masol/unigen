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
//
// 【进度语义】
//   旧实现只有 5 → 10~55（下载进度） → 60（解压起始） → 75（后处理起始）
//   → 88（verify 起始）→ 100。用户在解压和后处理两段长时间看到进度
//   「不动」，误以为卡死。
//
//   本次改进（非侵入式）：
//     · `#stepExtract` 接入 `extractArchive.onEntry` 的**真实**字节进度，
//       映射到 [EXTRACT_PROGRESS_BASE, EXTRACT_PROGRESS_CAP] 区间；
//       同时挂独立心跳兜底：tar.xz / tar.bz2 这类「解压成中间 .tar 才能
//       枚举条目」的场景，`onEntry` 会长时间不触发（甚至要等整包解完），
//       心跳保证 60% → 80% 之间平滑推进，绝不越过 80%。
//     · `#stepPostExtract` 该接口本身不接受进度回调（`applyPostExtract`
//       无此参数），只能按时间线性外推：区间
//       [POST_EXTRACT_PROGRESS_BASE, POST_EXTRACT_PROGRESS_CAP]，默认
//       预期耗时 `POST_EXTRACT_EXPECTED_MS`（1 小时）；硬上限 92%，
//       即使后处理运行 1.5 小时也不会越界。
//     · `#stepVerify` 起始点从 88 提到 94（80→92→94→100 收尾紧凑）。
//
// 【isChina 时下载源策略 —— 不按延迟重排】
//   见 `#stepProbe` 顶部注释。核心：`getDefaultArchiveUrls` 已在 isChina 时
//   把 `baseUrls.china` 排在 `baseUrls.official` 前，直接保留配置顺序即可；
//   不再用 `sortByLatency` 覆盖用户意图 —— 因为 probe 测不出 GitHub 的
//   "可达但不稳定"（限速 / 中途断流 / IPv6 换节点等），重排反而会把用户
//   带到"看着快、实际失败"的国外源。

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

/**
 * 把进度值四舍五入到 0.1%，避免把浮点脏数据写进状态（`99.99999...`）。
 */
function roundProgress(value: number): number {
    return Math.round(value * 10) / 10;
}

/**
 * 解压阶段的「进度总线」。
 *
 * 设计要点：
 *   - 真实进度（onEntry 累计字节）+ 心跳进度（onEntry 长时间不触发时补足）
 *     **共用一个当前百分比**，每次写盘前取二者较大者；
 *   - 二者都对 `EXTRACT_PROGRESS_CAP` 做过硬截断，绝不越界；
 *   - 每一次推进都走 `status.persistProgress`（内部有节流），不再手动判断
 *     间隔，避免与 StatusManager 的策略双份维护；
 *   - onEntry 只累加、不直接写；写盘交给主循环里的「定时 flush」
 *     与「结束 flush」，避免大归档几百个条目导致的高频写盘（虽然
 *     persistProgress 有节流，但每次调用的读取 / set 都有开销）。
 */
interface ExtractProgressTracker {
    /** 累计已回调的字节数。 */
    addBytes(bytes: number): void;
    /** 立刻把当前进度写盘（用于起点 = EXTRACT_PROGRESS_BASE）。 */
    flush(force?: boolean): void;
    /** 停止心跳定时器，但**不**清除当前进度（由调用方决定是否再 flush）。 */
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

    const interval = Math.max(
        1,
        (EXTRACT_PROGRESS_CAP - EXTRACT_PROGRESS_BASE) /
        Math.max(
            1,
            EXTRACT_PROGRESS_BYTES_PER_TICK === 0
                ? 1
                : 1,
        ),
    );
    // ↑ 保留一个防御性变量（不使用）：真实推进量由字节计算，无需"每 tick"公式。
    void interval;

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
    // 心跳定时器不需要 unref —— 该流水线在 finally 里 stop() 掉，
    // 且都从主进程 run 里 await，不会被误判为"隐藏引用"。

    return {
        addBytes(bytes) {
            if (!Number.isFinite(bytes) || bytes <= 0) return;
            totalBytes += bytes;
            lastEntryAt = Date.now();
            // 由字节进度直接驱动一次 flush（节流由 StatusManager 承担）；
            // 这样当条目很细、间隔很长时，也不会错过累计的百分比。
            flush();
        },
        flush(force = false) {
            if (force) {
                // force 只影响 StatusManager 的写入判定；这里先合成一次
                // 真实进度判断再调用，避免把"没变"也 force 进去。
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

    /**
     * 候选源测速 + 排序；存到 context.orderedUrls。
     *
     * ── isChina 时的策略：严格保留配置顺序，不按延迟重排 ────────────
     *
     * 前提：`SpecEngine.getDefaultArchiveUrls` 在 isChina 时已经返回
     * `[baseUrls.china..., baseUrls.official...]` —— `official` 作为兜底。
     * 这是"用户意图"的编码：**isChina ⇒ 国内镜像优先**。
     *
     * 历史实现无条件 `sortByLatency(probed)` 重排，只要 GitHub probe
     * 延迟略低于国内镜像，GitHub 就会被提到首位。而 probe 只能测
     * "**瞬时 HEAD 延迟**"，测不出 GitHub 的"**可达但不稳定**"：
     *   - 大文件下载触发限速 / 中途断流；
     *   - IPv6 路由抖动；
     *   - DNS 轮询换节点后落到慢的边缘；
     *   - 带宽压制（前几百 KB 很快，后续掉速）。
     * 这些在 probe 阶段完全不可见 —— 于是用户在 isChina 下"看着走
     * 了快源，实际失败或走了 ghproxy"，且不明白为什么。
     *
     * 因此改为：
     *   - **isChina=true**：`orderedUrls = [...urls]`，**不重排**。
     *     probe 仍然跑，但结果**只用于诊断日志**（可达性提示），
     *     不影响顺序。顺序完全由 `getDefaultArchiveUrls` 决定
     *     （国内在前、官方兜底）。
     *   - **isChina=false**：保持原行为 —— 按 latency 排序。
     *
     * 【为什么不做"可达优先"重排（即使 isChina）】
     *   若按"可达的排前面、不可达的排末尾"重排，那么当某个国内镜像
     *   的 HEAD 临时抖动失败（CDN 边缘 5xx、1 次超时等）时，GitHub
     *   会被提前 —— 这恰好违反"isChina 时国外源永远在最后"的产品
     *   语义。相比之下，让 USTC 先试后快速失败（download 秒级
     *   failthrough 到下一源），远比"被 GitHub 的不稳定下载流拖住"
     *   好得多。
     *
     * 【probe 仍然跑的原因】
     *   - 提供诊断：若所有源都不可达，能在下载前给用户一条 warn；
     *   - 提供诊断：若只有部分源可达，能在日志里明示；
     *   - 不改执行路径，不影响顺序 —— 纯粹的"观测动作"。
     */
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
                // ── isChina：严格保留配置顺序 ──
                //
                // probe 仅用于诊断，无论其返回什么都**不**改 orderedUrls。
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
                // ── 非 isChina：保持原行为 —— probe + 按延迟排序 ──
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

    /**
     * 解压（stripPrefix / allowSymlinks 由 spec 决定）。
     *
     * 【真实进度】
     *   `extractArchive` 已对 zip / tar / bz2 / xz 全系列提供 `onEntry`
     *   回调（逐条目触发）。我们用累计字节数映射到
     *   [EXTRACT_PROGRESS_BASE, EXTRACT_PROGRESS_CAP] 区间：
     *     每 `EXTRACT_PROGRESS_BYTES_PER_TICK` 字节 +1%，硬截断 80%。
     *
     * 【兜底心跳】
     *   - `.tar.xz / .tar.bz2` 场景，`extractArchive` 会先把归档解成
     *     临时 `.tar` 再交给 `tar.x`，此阶段的 `onEntry` 长时间不触发
     *     （甚至要等整个解压完成）。
     *   - `.xz / .bz2` 单文件场景，`extractSingleFile` 只在**结尾**
     *     触发一次 onEntry。
     *   - 中途大文件（例如 .zip 里的超大 entry）会导致 onEntry 长时间
     *     不触发。
     *   因此我们挂独立心跳，超过 `EXTRACT_HEARTBEAT_IDLE_MS` 未收到
     *   `onEntry` 时，每 `EXTRACT_HEARTBEAT_INTERVAL_MS` 推进
     *   `EXTRACT_HEARTBEAT_STEP`（0.5%）。心跳同样受 80% 硬上限约束。
     */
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
        safeReport(taskId, "extracting", message, EXTRACT_PROGRESS_BASE);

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
                    // `onEntry` 第二参数是本次条目的字节；zip 侧
                    // `data.length`；tar 侧 `entry.size`；bz2 / xz 侧是
                    // 文件 stat.size（其实整个解压在结尾才回调一次）。
                    // 全类型都处理为 "累加字节"，不依赖具体归档格式。
                    tracker.addBytes(typeof bytes === "number" ? bytes : 0);
                },
            });
        } finally {
            tracker.stop();
            // 解压成功（或失败）后都再 flush 一次：让"到达 80% 上限"
            // 或"失败时停留在最后一次真实进度"的语义更清晰。
            // 失败时该 flush 也写一次，无所谓：随后 handleError 会覆盖。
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

    /**
     * 后处理钩子（nodejs 符号链接 / msys2 镜像 / uv python install）。
     *
     * 【进度策略】
     *   该接口本身无进度回调，且下层的 `uv python install` / `pacman -Syy`
     *   进度输出难以稳定解析，因此采用**时间线性外推**（保守系数）：
     *     - 区间：[POST_EXTRACT_PROGRESS_BASE, POST_EXTRACT_PROGRESS_CAP]；
     *     - 预期总耗时：`POST_EXTRACT_EXPECTED_MS`（默认 1 小时）。
     *   即每 1s 推进 `(92 - 80) / 3600 ≈ 0.0033%`——用户在 1 小时里看到
     *   从 80.0 缓慢爬到 92.0，绝不越界。
     *
     *   即便后处理超过 1 小时，达到 92% 后也不再上升；pipeline 的
     *   `#stepVerify` 一结束会直接跳到 100%，用户不会感到"卡在 92%"。
     */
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

        // 时间线性外推 + 硬上限。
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
                if (next > POST_EXTRACT_PROGRESS_CAP) return; // 防御性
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
            // 后处理结束（或失败）都看一眼：正常结束时把进度提到 CAP，
            // 让随后 `#stepVerify` 的 94% 跳变看起来像"顺利过渡"。
            // 失败时最后一步可能停留在中间值 —— 无所谓，handleError
            // 会覆盖为 failed。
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

    /** 验证主可执行文件。 */
    async #stepVerify(context: PipelineContext): Promise<void> {
        const { engineId, handler, executablePath, taskId, signal } =
            context;
        if (!executablePath) {
            throw new Error(`[${engineId}] 内部状态：locate 阶段未完成。`);
        }
        throwIfAborted(signal, engineId);

        const message = `正在验证 ${engineId} 运行时...`;
        // 起始点用 POST_EXTRACT_PROGRESS_CAP 之后紧邻的 94，避免与
        // 后处理的最终 92 之间产生"看起来倒退"的错觉。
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
                this.#emitReady(engineId);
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
        this.#emitFailed(engineId, message);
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

    /**
     * 广播 `code-runtime:ready`。
     *
     * 必须由 Pipeline 在“状态已写为 ready”之后调用；懒安装等待者收到
     * 事件后会立即 `assertReady()`，因此顺序不能反过来。
     */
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
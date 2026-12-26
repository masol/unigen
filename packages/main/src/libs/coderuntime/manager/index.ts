// packages/main/src/libs/coderuntime/manager/index.ts
//
// 代码运行时管理器：应用级单例。
//
// 本层只保留 facade 与生命周期编排；状态 / spec / 运行时 / pipeline /
// registrar 均在 manager/*.ts。
//
// 【缓存异步性】
//   本类内的公开方法**不**直接使用 `SpecCache.getSync()`：
//     - `getSync` 只查内存缓存、不做 IO，返回 `undefined` 时**无法区分**
//       "确实没有这个 spec" 与 "缓存还没加载"；
//     - 一旦调用点假设"未命中 = 不存在"，就会把"还没加载"当作"不存在"，
//       产生假阴性（如把有归档的工具当作无归档、放过"删除内置"）。
//   需要 spec 数据的地方统一 `await #specs.get(id)`（缓存未命中时按 id
//   单查并回填）；需要"批量列表"的地方先 `#specs.load()`。
//
// 【evtbus 广播】
//   本类在"引擎失败 / 取消"收敛点发布 `code-runtime:*` 事件；
//   就绪事件由 `Pipeline` 在状态写 `ready` 后发布，供工具层懒安装等待
//   使用。广播点：
//     - `Pipeline` 内部就绪 / 失败 / 取消（含回退系统运行时）；
//     - `disableEngine`（取消 / 停用）；
//     - `uninstallEngine`（走 disableEngine 分支）。
//
// 【enabled 闸口】
//   `assertReady` 是公开 API，被懒安装层 / 工具内部 `resolveRuntime`
//   调用。**必须在入口处拒绝 enabled === false 的调用**，否则：
//     - `RuntimeResolver.assertReady` 的系统兜底自愈会在未启用时被触发，
//       探测到系统已安装的运行时并写 ready，绕过用户显式启用意图；
//     - 未来新增调用点若误用 assertReady，将形成权限绕过通道。
//   `RuntimeResolver.assertReady` 内部自愈逻辑（含系统兜底）依然保留，
//   但它现在只在 enabled === true 时才会被触达（Pipeline.run 已有
//   enabled 判断，manager.assertReady 亦加了本道校验）。
//
// 【init 幂等】
//   `init()` 是应用启动编排入口，被 `app.whenReady()` 等路径调用。
//   修复：`#initPromise` 记录进行中的 init，并发调用直接复用；
//   且 init 一旦完成就不再重跑（一次性语义）。
//
// 【懒安装入口聚合】
//   `ensureEngineReadyOrThrow` 已聚合到 `./lazy-ensure.ts`，实际逻辑在
//   `runEnsureEngineReadyOrThrow(service, pending, engineId, opts)`；
//   本类只持有 `#pending` 私有字段并转调。
//
// 【PATH 注入：getReadyBinDirs】
//   详见方法 JSDoc + `types.ts#CodeRuntimeService.getReadyBinDirs`。
//
//   本类额外提供 `getReadyBinDirs()`：汇总当前已就绪运行时的可执行文件
//   所在目录（去重），供 `tool-factory` / `exec.ts` 在构造子进程 env 时
//   前置到 PATH。
//
//   为什么带 TTL 缓存：
//     - bash 调用极其频繁（每条命令一次 execute → 一次 PATH 注入）；
//     - 全量枚举 + status.read 有可测量的成本；
//     - TTL（5 秒）内命中缓存 → 无额外开销；过期后重新扫描。
//
//   `disableEngine` / `uninstallEngine` 显式 `#binDirsCache = null`
//   把「停用后旧 bin 目录仍在 PATH」的窗口压到 0；`Pipeline.run` 成功
//   路径不清缓存 —— 让「新工具」有 5 秒延迟，属已知小取舍。
//
//   `uv tool install` 的 shim 目录（`UV_TOOL_BIN_DIR`）**仅当 `python`
//   engine enabled 且 status ready 时**加入 —— 之前无条件加是语义错（
//   在 python 未启用 / 未装 uv 时 PATH 会多一条死目录）；本次修正。

import { stableConfig } from "$libs/store/stable.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { createEngineFromSpec } from "$libs/toolspec/engine-factory.js";
import {
    deleteExternalSpec,
    writeExternalSpec,
} from "$libs/toolspec/loader.js";
import type {
    LoadedToolSpec,
    ToolSpec,
} from "$libs/toolspec/types.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { evtbus } from "$libs/utils/evtbus.js";
import {
    codeRuntimeDir,
    codeRuntimeDownloadDir,
    codeRuntimePackageRoot,
} from "$libs/utils/sys/dir.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { complete, fail, report } from "$libs/utils/task-progress.js";
import type {
    CodeRuntimeEngineId,
    CodeRuntimeEngineStatus,
} from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import type {
    CodeRuntimeService,
    EngineRuntimeHandler,
    EnsureEngineReadyOptions,
    ReadyRuntime,
    RegisterToolFn,
} from "../types.js";
import { runEnsureEngineReadyOrThrow } from "./lazy-ensure.js";
import { Pipeline } from "./pipeline.js";
import { ToolRegistrar } from "./registrar.js";
import { RuntimeResolver } from "./runtime.js";
import { SpecCache } from "./spec.js";
import { StatusManager } from "./status.js";

// ── 工具函数 ─────────────────────────────────────────────────────

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** 路径是否存在（`fs.access` 语义）。 */
async function pathExists(target: string): Promise<boolean> {
    try {
        await fs.access(target);
        return true;
    } catch {
        return false;
    }
}

// ── 对外类型 ─────────────────────────────────────────────────────

export interface CodeRuntimeInitOptions {
    registerTool?: RegisterToolFn;
}

export interface EnsureEngineOptions {
    registerTool?: RegisterToolFn;
}

/**
 * `uninstallEngine` 的返回值。
 *
 * 区分字段是为了让调用方（UI / API）能翻译成用户友好的提示：
 *   - `removedRoot` / `removedDownload`：磁盘上原本有没有东西、删没删；
 *   - `alreadyAbsent`：一个都没有（幂等调用）；
 *   - `failedRemovals`：磁盘删除过程报告了错误（此时仍写 `not_ready`，
 *     但抛错给上层，避免"以为删了其实没删"）。
 */
export interface UninstallEngineResult {
    /** 是否删除了可执行文件根目录（含原来是否存在的判断）。 */
    removedRoot: boolean;
    /** 是否删除了下载缓存目录（含原来是否存在的判断）。 */
    removedDownload: boolean;
    /** 两项都不存在时 `true`；用于幂等性判断。 */
    alreadyAbsent: boolean;
    /** 磁盘删除失败的项（人类可读）；空数组表示全部成功。 */
    failedRemovals: string[];
}

// ── CodeRuntimeManager ──────────────────────────────────────────

export class CodeRuntimeManager implements CodeRuntimeService {
    #status = new StatusManager();
    #specs = new SpecCache();
    #engineCache = new Map<string, EngineRuntimeHandler>();
    #resolver = new RuntimeResolver(this.#status, this.#specs);
    #registrar = new ToolRegistrar(
        this.#specs,
        (id) => this.assertReady(id),
        () => this.getReadyBinDirs(),
    );
    #pipeline = new Pipeline(
        this.#status,
        this.#specs,
        this.#resolver,
        this.#registrar,
    );

    #chains = new Map<string, Promise<unknown>>();
    #inflight = new Map<string, Promise<CodeRuntimeEngineStatus>>();
    #controllers = new Map<string, AbortController>();

    /**
     * 懒安装的「同引擎并发去重」表。
     */
    #pending = new Map<string, Promise<void>>();

    /**
     * `init()` 的进行中 / 已完成 promise。
     */
    #initPromise: Promise<void> | null = null;

    /**
     * `getReadyBinDirs()` 的 TTL 缓存。
     */
    #binDirsCache: { dirs: string[]; expiresAt: number } | null = null;

    /** `getReadyBinDirs()` 缓存 TTL（毫秒）。 */
    readonly #BIN_DIRS_TTL_MS = 5_000;

    // ── spec 加载 ────────────────────────────────────────────────

    async refreshSpecs(): Promise<void> {
        this.#specs.clear();
        this.#engineCache.clear();
        await this.#specs.load();
    }

    async listToolspecs(): Promise<LoadedToolSpec[]> {
        if (this.#specs.size() === 0) {
            await this.#specs.load();
        }
        return this.#specs.list();
    }

    async addToolspec(spec: ToolSpec): Promise<void> {
        await writeExternalSpec(spec);
        await this.refreshSpecs();
    }

    /**
     * 删除外部 spec。
     */
    async removeToolspec(
        id: string,
    ): Promise<{ deleted: boolean; reason?: string }> {
        const existing = await this.#specs.get(id);
        if (existing && existing.source !== "external") {
            return {
                deleted: false,
                reason: `内置工具 "${id}" 不可删除。`,
            };
        }
        const deleted = await deleteExternalSpec(id);
        if (deleted) await this.refreshSpecs();
        return { deleted };
    }

    // ── 引擎解析 ────────────────────────────────────────────────

    async #resolveEngine(id: string): Promise<EngineRuntimeHandler> {
        const cached = this.#engineCache.get(id);
        if (cached) return cached;

        const loaded = await this.#specs.get(id);
        if (!loaded) {
            throw new Error(`未知的工具：${id}`);
        }
        const engine = createEngineFromSpec(loaded.spec);
        this.#engineCache.set(id, engine);
        return engine;
    }

    // ── 状态查询 ────────────────────────────────────────────────

    getStates(): Record<string, CodeRuntimeEngineStatus> {
        return this.#status.readAll().engines;
    }

    getState(engineId: string): CodeRuntimeEngineStatus | undefined {
        return this.#status.read(engineId);
    }

    /**
     * 当前平台是否有内置归档。
     */
    async hasDefaultArchive(engineId: string): Promise<boolean> {
        const loaded = await this.#specs.get(engineId);
        if (!loaded) return false;
        if (loaded.spec.install.strategy !== "download") return false;

        const archivePath = loaded.spec.install.archivePath;
        if (!archivePath) return false;

        const composite = `${process.platform}-${process.arch}`;
        return (
            composite in archivePath ||
            process.platform in archivePath ||
            "default" in archivePath
        );
    }

    /**
     * 已就绪工具运行时的可执行文件所在目录列表（去重）。
     *
     * 扫描逻辑：
     *   - 遍历 `codeRuntime.engines` 的 enabled 项；
     *   - 读取 `#status.read(id)`，仅当 `state === "ready"` 且有
     *     `executablePath` 时取其 dirname；
     *   - 去重后返回；
     *   - **仅当 `python` engine enabled 且 ready** 时额外追加
     *     `codeRuntimePackageRoot("uv", "bin")`（`UV_TOOL_BIN_DIR`，`uv
     *     tool install` 出的 shim 目录）—— 排最后 → 优先级低于 engine
     *     dirname。**之前无条件加是 bug**（python 未启用时 PATH 会多一条
     *     死目录）；本次修。
     *
     * 注意：
     *   - **只**读取 `status.executablePath`（primaryExecutable 的位置），
     *     不 rehydrate 多 executable 路径——多 executable 场景通常同目录
     *     （如 ffmpeg / ffprobe 同目录，一个 dirname 已覆盖）；
     *   - **不**过滤「已在 process.env.PATH 里出现的目录」——这个判定是
     *     `prependDirsToPath` 的语义（涉及 Windows 大小写 + pathSep 细节）；
     *   - **不**加 npm 装的包的 bin：npm 包 bin 散落在**每个 spec 独立
     *     prefix**（`codeRuntimePackageRoot("npm", spec.id)`），没法统一
     *     枚举、且它们主要走 MCP / packages 层消费 —— 有意不加。
     *
     * 详见 `types.ts#CodeRuntimeService.getReadyBinDirs`。
     */
    async getReadyBinDirs(): Promise<string[]> {
        const now = Date.now();
        if (this.#binDirsCache && this.#binDirsCache.expiresAt > now) {
            return this.#binDirsCache.dirs;
        }

        const cfg = stableConfig().get("codeRuntime");
        const engines = cfg?.engines ?? {};
        const seen = new Set<string>();
        const dirs: string[] = [];

        for (const [id, engineCfg] of Object.entries(engines)) {
            if (!engineCfg?.enabled) continue;
            const status = this.#status.read(id);
            if (status.state !== "ready") continue;
            const exePath = status.executablePath;
            if (!exePath) continue;
            const dir = dirname(exePath);
            if (!dir || seen.has(dir)) continue;
            seen.add(dir);
            dirs.push(dir);
        }

        // ── `uv tool install` 出的 shim 目录（`UV_TOOL_BIN_DIR`）──
        //
        // **仅当 `python` engine `enabled` 且 `state === "ready"`** 时加入。
        // 之前无条件加：python 未启用 / 未装 uv 时 PATH 里会多一条死目录
        // —— 无害但语义错，本次修正。
        //
        // 为什么是这个目录（而不是 npm 每个包的 prefix）：
        //   - `uv tool install` 的 shim **都**落在同一个「全局共享」目录
        //     （`UV_TOOL_BIN_DIR` = `codeRuntimePackageRoot("uv", "bin")`），
        //     **一个**（不是「一个包一个」）；
        //   - npm 包 prefix 是 per-spec per-id（`codeRuntimePackageRoot
        //     ("npm", spec.id)`）——「一个包一个」，**很多** —— 有意不加。
        const pythonEnabled = engines.python?.enabled === true;
        if (pythonEnabled) {
            const pythonStatus = this.#status.read("python");
            if (pythonStatus.state === "ready") {
                const uvToolBinDir = codeRuntimePackageRoot("uv", "bin");
                if (uvToolBinDir && !seen.has(uvToolBinDir)) {
                    seen.add(uvToolBinDir);
                    dirs.push(uvToolBinDir);
                }
            }
        }

        this.#binDirsCache = {
            dirs,
            expiresAt: now + this.#BIN_DIRS_TTL_MS,
        };
        return dirs;
    }

    // ── 工具执行入口 ────────────────────────────────────────────

    /**
     * 断言引擎 ready 并返回 `ReadyRuntime`。
     *
     * **第一行必须校验 enabled**。
     */
    async assertReady(engineId: string): Promise<ReadyRuntime> {
        const enabled =
            stableConfig().get("codeRuntime")?.engines?.[engineId]
                ?.enabled === true;
        if (!enabled) {
            throw new Error(
                `[CodeRuntime] 工具 [${engineId}] 尚未启用；请先启用后再调用。`,
            );
        }
        const handler = await this.#resolveEngine(engineId);
        return this.#resolver.assertReady(engineId, handler);
    }

    async assertInstallable(engineId: string): Promise<void> {
        const handler = await this.#resolveEngine(engineId).catch((e) => {
            throwUnprocessable(
                `[CodeRuntime] 未知的工具：${engineId}（${errorMessage(e)}）`,
            );
        });

        const engineCfg = stableConfig().get("codeRuntime")?.engines?.[
            engineId
        ];
        if (engineCfg?.archiveUrl?.trim()) return;
        if (handler.hasDefaultArchive(process.platform, process.arch)) {
            return;
        }
        if (
            handler.getManualDownloadUrl?.(
                process.platform,
                process.arch,
            )
        ) {
            return;
        }
        if (
            await this.#resolver.detectSystemExecutable(engineId, handler)
        ) {
            return;
        }

        throw new Error(
            handler.getMissingRuntimeMessage?.() ??
            `工具 [${engineId}] 在当前平台（${process.platform}-${process.arch}）` +
            `没有内置下载源，也没有检测到系统已安装的运行时。` +
            `请自行安装后重新启用，或在 codeRuntime.engines.${engineId}.archiveUrl ` +
            `配置自定义下载源。`,
        );
    }

    /**
     * 工具调用入口：懒安装 + 等待就绪（`CodeRuntimeService` 接口的一部分）。
     */
    async ensureEngineReadyOrThrow(
        engineId: string,
        opts: EnsureEngineReadyOptions = {},
    ): Promise<void> {
        return runEnsureEngineReadyOrThrow(
            this,
            this.#pending,
            engineId,
            opts,
        );
    }

    // ── 停用 ────────────────────────────────────────────────────

    async disableEngine(engineId: string): Promise<void> {
        let abortedInstall = false;
        const controller = this.#controllers.get(engineId);
        if (controller) {
            abortedInstall = true;
            this.#controllers.delete(engineId);
            controller.abort();
        }

        const inflight = this.#inflight.get(engineId);
        if (inflight) {
            await inflight.catch(() => undefined);
        }

        await this.#registrar.unregister(engineId);

        // 停用后 `getReadyBinDirs` 缓存应立即失效（把窗口压到 0）。
        this.#binDirsCache = null;

        if (!abortedInstall) {
            this.#emitCompleted(
                engineId,
                "preparing",
                `${engineId} 运行时已停用。`,
            );
            this.#emitCanceled(engineId, "用户停用了该运行时。");
        } else {
            this.#emitCanceled(
                engineId,
                "安装被中止（用户停用 / 卸载或切换版本）。",
            );
        }
    }

    // ── 卸载（删除已安装产物） ──────────────────────────────────

    /**
     * 卸载某个 engine 的**已安装产物**。
     */
    async uninstallEngine(
        engineId: string,
    ): Promise<UninstallEngineResult> {
        try {
            await this.disableEngine(engineId);
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] ${engineId} 卸载前置 disableEngine 失败（继续清理）：${errorMessage(error)}`,
            );
        }

        const rootDir = codeRuntimeDir(engineId as CodeRuntimeEngineId);
        const downloadDir = codeRuntimeDownloadDir(
            engineId as CodeRuntimeEngineId,
        );

        const failedRemovals: string[] = [];

        const removeOne = async (
            target: string,
            label: string,
        ): Promise<boolean> => {
            try {
                const existed = await pathExists(target);
                await fs.rm(target, { recursive: true, force: true });
                if (existed) {
                    Logger.log(
                        `[CodeRuntime] 已删除 ${engineId} ${label}：${target}`,
                    );
                }
                return existed;
            } catch (error) {
                const message = `${label} 删除失败（${target}）：${errorMessage(error)}`;
                failedRemovals.push(message);
                Logger.warn(`[CodeRuntime] ${engineId} ${message}`);
                return false;
            }
        };

        const removedRoot = await removeOne(rootDir, "可执行文件目录");
        const removedDownload = await removeOne(
            downloadDir,
            "下载缓存目录",
        );
        const alreadyAbsent = !removedRoot && !removedDownload;

        this.#status.write(engineId, {
            state: "not_ready",
            installedRoot: null,
            executablePath: null,
            verifiedVersion: null,
            phase: null,
            message: null,
            progress: null,
            lastError:
                failedRemovals.length > 0
                    ? failedRemovals.join("\n")
                    : null,
        });
        this.#status.resetProgressThrottle(engineId);

        // 卸载完成后同样强制失效 `getReadyBinDirs` 缓存。
        this.#binDirsCache = null;

        if (failedRemovals.length > 0) {
            throwUnprocessable(
                `[CodeRuntime] ${engineId} 卸载未完全成功：` +
                failedRemovals.join("；"),
            );
        }

        if (!alreadyAbsent) {
            this.#emitCompleted(
                engineId,
                "preparing",
                `${engineId} 已卸载。`,
            );
            this.#emitCanceled(engineId, "运行时已卸载。");
        }

        return {
            removedRoot,
            removedDownload,
            alreadyAbsent,
            failedRemovals,
        };
    }

    // ── 安装入口 ────────────────────────────────────────────────

    async ensureEngine(
        engineId: string,
        options?: EnsureEngineOptions,
    ): Promise<CodeRuntimeEngineStatus> {
        const existing = this.#inflight.get(engineId);
        if (existing) return existing;

        const promise = this.#enqueue(engineId, () =>
            this.#dispatchPipeline(engineId, options?.registerTool),
        ).finally(() => {
            this.#inflight.delete(engineId);
        });
        this.#inflight.set(engineId, promise);
        return promise;
    }

    async #dispatchPipeline(
        engineId: string,
        registerTool?: RegisterToolFn,
    ): Promise<CodeRuntimeEngineStatus> {
        let handler: EngineRuntimeHandler;
        try {
            handler = await this.#resolveEngine(engineId);
        } catch (error) {
            Logger.error(
                `[CodeRuntime] ${engineId} 引擎解析失败：${errorMessage(error)}`,
            );
            const message = `[${engineId}] 引擎解析失败：${errorMessage(error)}`;
            this.#status.write(engineId, {
                state: "failed",
                installedRoot: null,
                executablePath: null,
                lastError: message,
            });
            this.#emitFailed(
                engineId,
                `${engineId} 运行时初始化失败。`,
                message,
            );
            return throwUnprocessable(message);
        }

        const controller = new AbortController();
        this.#controllers.set(engineId, controller);
        try {
            return await this.#pipeline.run(
                engineId,
                handler,
                controller,
                registerTool,
            );
        } finally {
            if (this.#controllers.get(engineId) === controller) {
                this.#controllers.delete(engineId);
            }
        }
    }

    #enqueue<T>(engineId: string, job: () => Promise<T>): Promise<T> {
        const prev = this.#chains.get(engineId) ?? Promise.resolve();
        const next = prev.then(job, job);
        this.#chains.set(
            engineId,
            next.then(
                () => undefined,
                () => undefined,
            ),
        );
        return next;
    }

    // ── 事件包装 ────────────────────────────────────────────────

    #emitCompleted(
        engineId: string,
        phase: string,
        message: string,
    ): void {
        const taskId = `code-runtime:${engineId}`;
        try {
            report(taskId, phase, message, 100);
            complete(taskId, message);
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 上报完成失败：${errorMessage(error)}`,
            );
        }
    }

    #emitFailed(engineId: string, message: string, detail: string): void {
        const taskId = `code-runtime:${engineId}`;
        try {
            fail(taskId, message, detail);
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 上报失败失败：${errorMessage(error)}`,
            );
        }

        try {
            evtbus.emit("code-runtime:failed", {
                engineId,
                message: `${message}\n${detail}`.trim(),
            });
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 广播 code-runtime:failed 失败：${errorMessage(error)}`,
            );
        }
    }

    #emitCanceled(engineId: string, reason: string): void {
        try {
            evtbus.emit("code-runtime:canceled", { engineId, reason });
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 广播 code-runtime:canceled 失败：${errorMessage(error)}`,
            );
        }
    }

    // ── 启动编排 ────────────────────────────────────────────────

    /**
     * 应用启动编排：归一化状态 → 加载 spec → 对每个已启用 id 跑 `ensureEngine`。
     *
     * **一次性语义**：进程生命周期内只跑一次；并发 / 后续调用直接
     * `await #initPromise`（见字段注释）。
     */
    async init(opts: CodeRuntimeInitOptions = {}): Promise<void> {
        if (this.#initPromise) return this.#initPromise;

        this.#initPromise = (async () => {
            try {
                this.#status.normalizeStale();
                await this.#specs.load();

                const cfg = stableConfig().get("codeRuntime");
                const enabledIds: string[] = [];
                for (const [id, engineCfg] of Object.entries(
                    cfg.engines ?? {},
                )) {
                    if (engineCfg?.enabled) enabledIds.push(id);
                }
                if (enabledIds.length === 0) {
                    Logger.log(
                        "[CodeRuntime] 没有启用任何工具；跳过安装与工具注册。",
                    );
                    return;
                }

                const registerTool: RegisterToolFn =
                    opts.registerTool ??
                    ((def: ToolDefinition<unknown, unknown>) =>
                        appLife.globalToolDB.register(def));

                let failureCount = 0;
                for (const id of enabledIds) {
                    try {
                        await this.ensureEngine(id, { registerTool });
                    } catch (error) {
                        failureCount += 1;
                        Logger.error(
                            `[CodeRuntime] ${id} 初始化失败，相关工具本次未注册：${errorMessage(error)}`,
                        );
                    }
                }

                Logger.log(
                    failureCount === 0
                        ? "[CodeRuntime] 初始化完成。"
                        : `[CodeRuntime] 初始化完成，${failureCount} 个工具失败（详见日志）。`,
                );
            } catch (error) {
                Logger.error(
                    `[CodeRuntime] 初始化编排失败（已兜底，不影响启动）：${errorMessage(error)}`,
                );
            }
        })();

        return this.#initPromise;
    }
}
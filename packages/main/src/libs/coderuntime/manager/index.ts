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
//   `#specs.getSync()` 仅在本类内部用于"已确认加载后的纯内存映射"场景
//   （目前不存在，保留了 `SpecCache` 接口但本类不再使用）。

import { stableConfig } from "$libs/store/stable.js";
import { globalToolDB } from "$libs/tooldb/globaltooldb.js";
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
import { complete, fail, report } from "$libs/utils/task-progress.js";
import type {
    CodeRuntimeEngineStatus,
} from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import type {
    EngineRuntimeHandler,
    ReadyRuntime,
} from "../types.js";
import { Pipeline } from "./pipeline.js";
import { ToolRegistrar } from "./registrar.js";
import { RuntimeResolver } from "./runtime.js";
import { SpecCache } from "./spec.js";
import { StatusManager } from "./status.js";
import type { RegisterToolFn } from "./types.js";

// ── 工具函数 ─────────────────────────────────────────────────────

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

// ── 对外类型 ─────────────────────────────────────────────────────

export interface CodeRuntimeInitOptions {
    registerTool?: RegisterToolFn;
}

export interface EnsureEngineOptions {
    registerTool?: RegisterToolFn;
}

// ── CodeRuntimeManager ──────────────────────────────────────────

export class CodeRuntimeManager {
    #status = new StatusManager();
    #specs = new SpecCache();
    #engineCache = new Map<string, EngineRuntimeHandler>();
    #resolver = new RuntimeResolver(this.#status, this.#specs);
    #registrar = new ToolRegistrar(
        this.#specs,
        (id) => this.assertReady(id),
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
     *
     * **异步**读取现有 spec 元数据：
     *   - 之前用 `getSync()`；在 `init()` 尚未完成 / 缓存被 `refreshSpecs`
     *     清空后，`getSync()` 返回 `undefined`，于是"内置工具不可删除"的
     *     保护判定 `existing && existing.source !== "external"` 变成
     *     `false && ...`，被静默绕过；
     *   - 虽然 `deleteExternalSpec(id)` 在文件不存在时返回 `false`（不会
     *     误删内置），但用户侧会收到 `deleted: false` 而不是"内置不可删"
     *     的解释 —— 这是行为降级，值得修。
     *
     * 修改点：`getSync` → `await get`（命中缓存直接返回、未命中走
     * `loadSpecById` 单查并回填；与 `assertInstallable` 的缓存一致性
     * 由 SpecCache 内部 Map 保证）。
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
     *
     * 语义：`true` 表示该 engine 在当前平台有 `install.archivePath` 声明，
     * 即可走 `download` 策略。
     *
     * **异步**：
     *   - 之前用 `getSync()`；缓存未命中（`init()` 尚未完成 / 手动
     *     `refreshSpecs` 之后）时直接返回 `undefined` → `return false`，
     *     造成"有归档却被当成无归档"的假阴性；
     *   - 现在通过 `await #specs.get(id)`，未命中时按 id 单查并回填。
     *
     * ⚠️ **签名变更**：`boolean → Promise<boolean>`。当前仓库内部**无
     * 调用方**（`Pipeline / assertInstallable / assertReady` 走的是
     * `SpecEngine.hasDefaultArchive`，本方法仅作为对外预检查 API 保留），
     * 因此不引入任何内部适配；若外部代码历史上有 `manager.hasDefaultArchive(x)`
     * 直接用返回值做判断，需要 `await`。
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

    // ── 工具执行入口 ────────────────────────────────────────────

    async assertReady(engineId: string): Promise<ReadyRuntime> {
        const handler = await this.#resolveEngine(engineId);
        return this.#resolver.assertReady(engineId, handler);
    }

    async assertInstallable(engineId: string): Promise<void> {
        // `#resolveEngine` 内部已 `await this.#specs.get()`，会回填缓存；
        // 这里**不需要**再显式 load 一次。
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

        if (!abortedInstall) {
            this.#emitCompleted(
                engineId,
                "preparing",
                `${engineId} 运行时已停用。`,
            );
        }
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

    #emitCompleted(engineId: string, phase: string, message: string): void {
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
    }

    // ── 启动编排 ────────────────────────────────────────────────

    async init(opts: CodeRuntimeInitOptions = {}): Promise<void> {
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
                    globalToolDB.register(def));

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
    }
}

const KEY = Symbol.for("unigen.singleton.codeRuntimeManager");

export const codeRuntimeManager: CodeRuntimeManager = ((
    globalThis as unknown as Record<symbol, CodeRuntimeManager | undefined>
)[KEY] ??= new CodeRuntimeManager());
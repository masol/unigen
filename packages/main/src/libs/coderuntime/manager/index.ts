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
//   历史实现没有幂等保护，导致：
//     - 两次 init 会各自跑一遍 `ensureEngine` 循环；
//     - `#inflight` 只合并"正在跑"的 ensureEngine，对"已 settle 的"
//       不生效（`#enqueue` 里的 `prev.then(job, job)` 会在 prev 已
//       resolve 时**立即**重跑 job）；
//     - 结果是每个 id 的 `detectSystemExecutable`（spawn / fs.stat +
//       fs.access 47 目录）被调两次，日志出现成对重复。
//   修复：`#initPromise` 记录进行中的 init，并发调用直接复用；
//   **且** init 一旦完成就不再重跑（一次性语义）——若未来需要"重跑
//   安装"，应显式提供 `reinit()`，而不是复用 `init`。
//   这样 `init()` 内部的 `ensureEngine` 循环对每个 id 只跑一次，
//   `detectSystemExecutable` 每个 id 只探测一次。
//
// 【懒安装入口聚合】
//   `ensureEngineReadyOrThrow`（原 `tools/utils/lazy-ensure.ts` 的实现）
//   已经聚合到本目录的 `./lazy-ensure.ts`，实际逻辑在
//   `runEnsureEngineReadyOrThrow(service, pending, engineId, opts)`；
//   本类只持有 `#pending` 私有字段并转调。工具层通过
//   `appLife.coderuntime.ensureEngineReadyOrThrow(...)` 使用，
//   不再直接 import `tools/utils/lazy-ensure.ts`，也不再 import
//   manager —— 由此打断 `tooldb/tools/proc` ↔ `coderuntime` 的循环。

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
} from "$libs/utils/sys/dir.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { complete, fail, report } from "$libs/utils/task-progress.js";
import type {
    CodeRuntimeEngineId,
    CodeRuntimeEngineStatus,
} from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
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
     *
     * 语义：
     *   - key = `engineId`，value = 正在等待的 promise；
     *   - 并发工具调用命中同一个 key 时复用（避免重复 `ensureEngine`）；
     *   - 无论成功失败，结束时 `delete`（下次调用会重新走 `assertReady`
     *     快路径，命中磁盘就不会再触发安装）。
     *
     * **为何是私有字段而非模块级全局**：
     *   - 归属到实例：多实例 / 单元测试之间不会串状态；
     *   - `runEnsureEngineReadyOrThrow` 通过参数注入使用，本文件不引入
     *     模块级可变状态；
     *   - 与 `#inflight`（manager 内部 `ensureEngine` 去重）职责分离：
     *     `#inflight` 去重「安装管线」，`#pending` 去重「等待就绪的外层
     *     promise」。
     */
    #pending = new Map<string, Promise<void>>();

    /**
     * `init()` 的进行中 / 已完成 promise。
     *
     * 语义（一次性）：
     *   - 首次调用 → 创建 promise 并缓存；
     *   - 再次调用（无论首次是否完成）→ 直接返回同一个 promise；
     *   - 一旦 settle，**永不重置**。
     *
     * 为什么需要：
     *   - 历史实现里 `init()` 没有幂等保护，`app.whenReady()` / 热重载 /
     *     多窗口等路径可能触发两次 `init()`；
     *   - `ensureEngine` 的 `#inflight` 只合并"**正在跑**"的调用；对于
     *     "已经 settle"的调用，`#enqueue` 的 `prev.then(job, job)` 会
     *     **立即**重跑 `#dispatchPipeline`；
     *   - 结果是每个 id 的 `detectSystemExecutable`（spawn / fs.stat +
     *     fs.access 47 个目录）被调两次，日志出现成对重复。
     *
     * 为什么不清空：
     *   - `init` 是启动编排，进程生命周期内**只应跑一次**；
     *   - 若未来需要"重跑安装"，应显式提供 `reinit()`（例如先
     *     `disableEngine` 全部，再 `init()`），而不是让 `init` 自身
     *     可重入 —— 后者会让"init 被误多次调用"变成静默行为。
     */
    #initPromise: Promise<void> | null = null;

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
     *
     * ⚠️ 与 `uninstallEngine` 的边界：
     *   - `removeToolspec`：只删 spec 文件（external/*.json）；不动运行时产物；
     *   - `uninstallEngine`：只删运行时产物（rootDir / downloadDir）；
     *     不动 spec 文件。
     *   一个工具"完全清理"需要两步：
     *     await uninstallEngine(id);   // 先清磁盘
     *     await removeToolspec(id);    // 再删规范
     *   内置 / programmatic spec 无法被 removeToolspec 删除，
     *   但其运行时仍可被 uninstallEngine 清空（状态回 not_ready）。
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

    /**
     * 断言引擎 ready 并返回 `ReadyRuntime`。
     *
     * **第一行必须校验 enabled**：
     *   - `RuntimeResolver.assertReady` 的语义是“尽力自愈”（磁盘自愈 +
     *     系统运行时兜底）；如果未启用也允许调用，就会在 `status` 为
     *     `not_ready` 且当前平台无内置归档时（例如 Linux / macOS 上的
     *     bash），探测系统已安装的运行时并**写 ready** —— 有意的系统
     *     兜底自愈会变成对用户“未启用”意图的静默绕过；
     *   - 未来任何新增调用点若把 `assertReady` 当“探测一下是否可用”用，
     *     本道校验都能守住。
     *
     * 正常流程：
     *   - 已启用 → 走 resolver（磁盘 / 系统兜底）；
     *   - 未启用 → 抛错，由上层（懒安装层）翻译成“请先启用”。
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
        // manual 策略：用户自行下载安装，只要当前平台/地区能拿到下载页 URL
        // 就视为"可启用"。真正是否会安装，由 Pipeline 的 manual 分支执行
        // 浏览器打开 → 确认 → 路径探测/询问 → verify。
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
     *
     * 委托给 `./lazy-ensure.ts` 的 `runEnsureEngineReadyOrThrow`；把
     * `this`（作为 `CodeRuntimeService`）和本类的 `#pending`（同引擎
     * 并发去重表）显式传入，避免懒安装逻辑再使用模块级全局状态。
     *
     * 【为什么不直接内联】
     *   `manager/index.ts` 已经承载了状态 / spec / 生命周期编排；把
     *   400 行懒安装逻辑直接塞进来会让单文件超过 1000 行。把这块放在
     *   同目录的 `lazy-ensure.ts` 中，既保持「属于 coderuntime」的
     *   归属感，又保持单文件可读性。
     *
     * 【对外契约】
     *   本方法是 `CodeRuntimeService` 接口的一部分；工具层通过
     *   `appLife.coderuntime.ensureEngineReadyOrThrow(...)` 调用，
     *   不再直接 import `coderuntime/manager` —— 这就是打断循环依赖
     *   的关键。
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

        if (!abortedInstall) {
            this.#emitCompleted(
                engineId,
                "preparing",
                `${engineId} 运行时已停用。`,
            );
            // 停用 ≠ 取消；对等待者而言是"不会成功"的信号。
            this.#emitCanceled(engineId, "用户停用了该运行时。");
        } else {
            // 主动 abort 也视为取消 —— 等待者不能无限等下去。
            this.#emitCanceled(
                engineId,
                "安装被中止（用户停用 / 卸载或切换版本）。",
            );
        }
    }

    // ── 卸载（删除已安装产物） ──────────────────────────────────

    /**
     * 卸载某个 engine 的**已安装产物**。
     *
     * 【语义边界】
     *   - 仅清理"磁盘上装出来的东西"：可执行文件根目录 + 下载缓存；
     *   - **不**触碰 `stableConfig.codeRuntime.engines[id]` 的意图字段
     *     （enabled / version pin / archiveUrl / archiveSha256 / registry /
     *     extractStripPrefix / executableRelativePath）；
     *   - **不**删除 spec 文件（那是 `removeToolspec` 的职责）；
     *   - 结束后状态回写 `not_ready`。
     *
     * 【为什么下载缓存也必须删】
     *   `Pipeline.#stepDownload` 里 `skipExisting: true` 会复用旧归档；
     *   若只删解压目录、不删缓存，用户"升级版本"时永远装出旧归档。
     *
     * 【为什么先 disableEngine】
     *   - 若用户此时正在安装（inflight），必须先 Abort 再等其结算；
     *   - 已注册的工具若继续存在，null 调用会报"运行时丢失"，体验差；
     *   - `disableEngine` 内部已经处理了取消 + 等结算 + 注销。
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

    /**
     * 任务进度完成上报（**不**广播 `code-runtime:ready`）。
     *
     * `disableEngine` / `uninstallEngine` 也会调用本方法把进度条收尾；
     * 这些场景显然不是“运行时已就绪”。就绪事件统一由 `Pipeline` 在
     * 状态写为 `ready` 后发布，避免“停用/卸载”被等待者误判为就绪。
     */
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
     * 应用启动编排：归一化状态 → 加载 spec → 对每个已启用 id 跑
     * `ensureEngine`。
     *
     * **一次性语义**：进程生命周期内只跑一次；并发 / 后续调用直接
     * `await #initPromise`（见字段注释）。
     *
     * 历史实现没有幂等保护，导致两次 `init()` 会各自跑一遍
     * `ensureEngine` 循环 —— 而 `#inflight` 只合并"**正在跑**"的调用，
     * 对"已经 settle"的不生效（`#enqueue` 的 `prev.then(job, job)`
     * 会在 prev 已 resolve 时**立即**重跑 job）。结果是每个 id 的
     * `detectSystemExecutable` 被探测两次，日志成对重复。
     *
     * 修复：首次调用创建 `#initPromise` 并缓存；后续调用直接复用。
     * 一旦 settle，`#initPromise` **不重置** —— 若未来需要"重跑安装"，
     * 应显式提供 `reinit()`（例如先 `disableEngine` 全部，再 `init`），
     * 而不是让 `init` 自身可重入。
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
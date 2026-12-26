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
//   调用。**必须在入口处拒绝 enabled === false 的调用**。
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
//   engine enabled 且 status ready 时**加入。
//
//   **本轮新增**：`python` engine ready 时把 uv 路径类 env 同步到
//   `process.env`（`syncUvProcessEnv`），并确保 managed Python 路径被
//   持久化记录 + `UV_PYTHON` 被设置（`ensureManagedPythonRecorded`）。
//   `UV_PYTHON_BIN_DIR` 在 `python.runtime.ts` 里被指向
//   `codeRuntimeDir("python")`（uv 二进制所在目录）—— 该目录已在 PATH
//   里（来自 `dirname(executablePath)`），shim 就会落在那里，无需再加
//   新 PATH 条目。
//
// 【`dirname(executablePath)` 退化过滤 — 上一轮新增】
//   用户在 Windows 上实测的前一轮：PATH 第 6 位出现单独的 `/` 条目。
//   本轮**已查明源头**：它就是 `bash` engine 的 dirname
//   (`<userData>/runtime/code/bash/msys64`) —— 经 MSYS2 的 `/etc/profile`
//   的 `cygpath -p` 转换后成了 `/`。该条目是**垃圾**。
//
// 【skip `bash` engine】
//   不再把 `bash` 的 dirname 放进 PATH。原因：
//     1. `bash` 的 dirname = `<userData>/runtime/code/bash/msys64` =
//        **MSYS2 发行版根目录**，不是「给其它命令用的 bin」；
//     2. `bash` 命令自身已由 MSYS2 默认 PATH 提供 —— 我们 spec 的
//        `executableName = msys2_shell.cmd`（Windows 上靠 execa 直接传
//        绝对路径），不需要 PATH 里找；
//     3. 正好是那个 `/` 的源头 —— 跳过它就直接消灭 `/`。
//   其它 engine 的 dirname 不受影响。
//
// 【installedRoot 兜底】
//   若 `exePath` 畸形（如 `/uv.exe`）→ dirname 变成 `/`、`\`、`.`、
//   `..`、Windows 驱动根… → 丢原 dir、用 installedRoot 兜底（否则跳过）。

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
// uv 路径类 env 同步 + managed Python 路径持久化。
// 方向与既有 `createEngineFromSpec` / `ToolRegistrar` 的 import 一致
// （coderuntime → toolspec）；不引入新层依赖。
import {
    ensureManagedPythonRecorded,
    syncUvProcessEnv,
} from "$libs/toolspec/programmatic/python.runtime.js";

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

/**
 * 判断 `dirname(executablePath)` 是否得出了「不能进 PATH 的退化值」。
 *
 * 判定（保守 — 宁可**少**加个目录，也不把垃圾塞进 PATH）：
 *   - 空串 / `.` / `..` / `/` / `\`；
 *   - Windows：驱动根（`C:\` / `C:/` / `C:`）、UNC 根（`\\server\share`）。
 *
 * 注意：只按**整值**判；`/opt/foo`、`C:\Users\…` 这类正常目录**不**受
 * 影响。
 */
function isDegenerateBinDir(dir: string): boolean {
    if (!dir) return true;
    if (
        dir === "/" ||
        dir === "\\" ||
        dir === "." ||
        dir === ".."
    ) {
        return true;
    }
    if (process.platform === "win32") {
        // 驱动根：`C:\`、`C:/` 或裸 `C:`。
        if (/^[A-Za-z]:[\\/]?$/.test(dir)) return true;
        // UNC 根：`\\server\share`（可选尾分隔符）。
        if (/^[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/]?$/.test(dir)) return true;
    }
    return false;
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

// ── CodeRuntimeService ──────────────────────────────────────────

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
     *   - **跳过 `id === "bash"`** —— 它的 dirname (`<userData>/runtime/
     *     code/bash/msys64`) 是 MSYS2 发行版根目录而非 tool-bin（且它在
     *     Windows 上经 MSYS2 的 cygpath 会变成 `/` 进 PATH）。详见文件
     *     头注释。
     *   - 读取 `#status.read(id)`，仅当 `state === "ready"` 且有
     *     `executablePath` 时取其 dirname；
     *   - **退化过滤**：`dirname` 命中退化值（`/`、`\`、`.`、`..`、
     *     Windows 驱动根、UNC 根）→ 丢掉，并打 warn；若 `status.
     *     installedRoot` 有效且不同于它 → 兜底用 `installedRoot`；
     *   - 去重后返回；
     *   - **仅当 `python` engine enabled 且 ready** 时额外追加
     *     `codeRuntimePackageRoot("uv", "bin")`（`UV_TOOL_BIN_DIR`，
     *     `uv tool install` 出的 shim 目录；排最后 → 优先级低于 engine
     *     dirname），**并且**：
     *       · 调 `syncUvProcessEnv()` 把 uv 路径类 env 同步到 `process.env`；
     *       · 调 `ensureManagedPythonRecorded()` 确保 managed Python 路径被
     *         持久化记录 + `process.env.UV_PYTHON` 已设置（否则 bash 里
     *         `uv run` 会 fallback 到 `~/.local/share/uv/python` → 用系统
     *         python）。
     *
     * `uv python install` 出的 shim（`python` / `python3` / `python3.15`
     * 等）由 `python.runtime.ts` 里的 `UV_PYTHON_BIN_DIR =
     * codeRuntimeDir("python")` 定向，落在 `<runtime>/code/python` ——
     * 该目录本来就在本方法返回的 dirs 里（来自 python engine 的
     * `dirname(executablePath)`），**无需额外条目**。
     *
     * 注意：
     *   - **只**读取 `status.executablePath`（primaryExecutable 的位置）；
     *   - **不**过滤「已在 process.env.PATH 里出现的目录」——那个判定
     *     是 `prependDirsToPath` 的语义；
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

            // ── skip bash ──
            //
            // bash 的 `executablePath` 是 `<userData>/runtime/code/bash/
            // msys64/msys2_shell.cmd`；`dirname` 得 `<…>/bash/msys64` ——
            // MSYS2 **发行版**根目录（不是 tool-bin）。并且：Windows 上
            // 它会在 MSYS2 的 `/etc/profile` 做 `cygpath -p` 之后变成
            // **`/`**（PATH 里出现一单独的 `/` —— 那是**垃圾**，两轮前
            // 用户实测观测到的既成事实）。
            //
            // 不进 PATH 的正确性：
            //   1. `bash` 命令本身由 MSYS2 默认 PATH (`/usr/bin/bash`)
            //      提供 —— 与这里无关；
            //   2. `msys2_shell.cmd`（我们 spec 的 primaryExecutable）是
            //      由 execa **绝对路径** 直接 exec —— 不靠 PATH 找；
            //   3. bash 作为一个「runtime」不该再向 PATH 贡献「调度其他
            //      tool 的 bin」 —— 那是 nodejs / python / ffmpeg / aria2
            //      各自 dirname 的活儿。
            //
            // 别的 engine（nodejs / python / ffmpeg / aria2 / 外部 JSON）
            // 的 dirname 都是真正的 tool-bin 目录 —— 不入此 skip。
            if (id === "bash") continue;

            const status = this.#status.read(id);
            if (status.state !== "ready") continue;
            const exePath = status.executablePath;
            if (!exePath) continue;

            let dir = dirname(exePath);

            // ── 退化过滤 + installedRoot 兜底（详见文件头） ──
            if (isDegenerateBinDir(dir)) {
                Logger.warn(
                    `[CodeRuntime] getReadyBinDirs: engine "${id}" 的 ` +
                    `executablePath="${exePath}" 产生了非法 dirname="${dir}"` +
                    `（原始 dir 已跳过）—— 请检查该引擎的安装状态。`,
                );
                const fallback = status.installedRoot;
                if (
                    fallback &&
                    fallback !== dir &&
                    !isDegenerateBinDir(fallback)
                ) {
                    Logger.warn(
                        `[CodeRuntime] getReadyBinDirs: engine "${id}" 改用 ` +
                        `installedRoot="${fallback}" 作为 bin 目录。`,
                    );
                    dir = fallback;
                } else {
                    continue;
                }
            }

            if (!seen.has(dir)) {
                seen.add(dir);
                dirs.push(dir);
            }
        }

        // ── python engine 的两个额外 shim 目录 + UV env 同步 + managed
        //    Python 路径持久化 ──
        //
        // 仅当 `python` engine `enabled` 且 `state === "ready"` 时：
        //
        //   ① `UV_TOOL_BIN_DIR` = `codeRuntimePackageRoot("uv", "bin")`
        //      `uv tool install` 出来的工具的 shim。
        //
        //   ② `syncUvProcessEnv()`：把 `UV_*` 路径类 env 同步到
        //      `process.env`（`UV_PYTHON_INSTALL_DIR` 等）。
        //
        //   ③ `ensureManagedPythonRecorded(executablePath)`：确保 managed
        //      python 的实际可执行路径已被持久化（`<runtime>/code/python/
        //      .uv-python.json`）+ `process.env.UV_PYTHON` 已被设置。
        //
        // ③ 是「一次性确定路径、之后直接使用持久化绝对路径」的机制 ——
        // 这是**本轮架构级改进**：
        //   - 之前所有路径决策都依赖 env 推导（`UV_PYTHON_INSTALL_DIR` →
        //     uv 扫描 → uv 挑版本 → uv 启动），中间 4 层都可能被干扰
        //     （`~/.config/uv/uv.toml` 的 `python-preference`、`--no-project`
        //     的交互、`VIRTUAL_ENV` 残留、未来 uv 命名规则变化）；
        //   - 一旦某环节漂移，症状就是"uv 装完找不到自己装的 python，
        //     用系统 python"；
        //   - 持久化方案：装完立即记录 `uv python find <ver>` 输出的**绝对
        //     路径**；之后每次 `getReadyBinDirs`（cache miss 时，5 秒 TTL）
        //     读该文件 → 设 `process.env.UV_PYTHON=<abs>` → uv 看到绝对路径
        //     → **跳过所有"选哪个 python"的推理**。
        //
        // 首次读盘 + 若持久化 miss → spawn `uv python find`；后者正常情况
        // 不会触发（`pythonApplyPostExtract` 已完成安装 + 记录）；15 秒超时
        // 保护 + 失败不抛（降级到"uv 默认选择逻辑"）。
        const pythonEnabled = engines.python?.enabled === true;
        if (pythonEnabled) {
            const pythonStatus = this.#status.read("python");
            if (pythonStatus.state === "ready") {
                const uvToolBinDir = codeRuntimePackageRoot("uv", "bin");
                if (
                    uvToolBinDir &&
                    !isDegenerateBinDir(uvToolBinDir) &&
                    !seen.has(uvToolBinDir)
                ) {
                    seen.add(uvToolBinDir);
                    dirs.push(uvToolBinDir);
                }

                try {
                    syncUvProcessEnv();
                } catch (error) {
                    Logger.warn(
                        `[CodeRuntime] syncUvProcessEnv 失败（忽略）：` +
                        `${errorMessage(error)}`,
                    );
                }

                const uvExecutable = pythonStatus.executablePath;
                if (uvExecutable) {
                    try {
                        await ensureManagedPythonRecorded(uvExecutable);
                    } catch (error) {
                        Logger.warn(
                            `[CodeRuntime] ensureManagedPythonRecorded 失败` +
                            `（忽略，uv 将走默认选择逻辑）：${errorMessage(error)}`,
                        );
                    }
                }
            }
        }

        this.#binDirsCache = {
            dirs,
            expiresAt: now + this.#BIN_DIRS_TTL_MS,
        };

        // 诊断：让「到底哪些目录进了 PATH」可 grep（每 5 秒最多一条）。
        Logger.debug(
            `[CodeRuntime] getReadyBinDirs → ` +
            `${dirs.length === 0
                ? "（空）"
                : `[${dirs.length}] ${dirs.join(" | ")}`
            }`,
        );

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
     * 工具调用入口：懒安装 + 等待就绪。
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
     * 应用启动编排：归一化状态 → 加载 spec → 对每个已启用 id 跑
     * `ensureEngine`。
     *
     * **一次性语义**：进程生命周期内只跑一次。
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
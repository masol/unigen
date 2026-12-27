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
//   **本轮新增**：
//     - nodejs engine ready 时调 `syncNpmProcessEnv()` —— 把 npm 的
//       `npm_config_prefix` / `npm_config_cache` / `npm_config_registry`
//       同步到 `process.env`；并把 `npmGlobalBinDir()`（= `_global` 或
//       `_global/bin`）加入 PATH 产出，让 `npm install -g <pkg>` 后的
//       裸名命令在 shell / node 里直接可用；
//     - python engine ready 时的 `syncUvProcessEnv()` 也同步
//       `UV_TOOL_BIN_DIR` / `UV_TOOL_DIR`（见 `python.runtime.ts` 文件头）；且
//       当 `UV_TOOL_BIN_DIR` 目录被创建时，它已通过下面的
//       `uvToolBinDir` 加入逻辑进入 PATH。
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
import { npmGlobalBinDir } from "$libs/toolspec/programmatic/npm-registry.js";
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
// npm 全局 env 同步（本轮新增）。
import { syncNpmProcessEnv } from "$libs/toolspec/programmatic/nodejs.runtime.js";
// uv 路径类 env 同步 + managed Python 路径**只读**应用。
// 方向与既有 `createEngineFromSpec` / `ToolRegistrar` 的 import 一致
// （coderuntime → toolspec）；不引入新层依赖。
import {
    applyPersistedPythonPath,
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
        if (/^[A-Za-z]:[\\/]?$/.test(dir)) return true;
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

export interface UninstallEngineResult {
    removedRoot: boolean;
    removedDownload: boolean;
    alreadyAbsent: boolean;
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

    #pending = new Map<string, Promise<void>>();

    #initPromise: Promise<void> | null = null;

    #binDirsCache: { dirs: string[]; expiresAt: number } | null = null;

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
     * 来源：
     *   - 每个 `enabled && status.state === "ready"` 引擎的
     *     `status.executablePath` 所在目录（`bash` 除外，见文件头注释）；
     *   - `node` 引擎就绪时额外包含：
     *       · npm 全局 bin 目录（`npmGlobalBinDir()` = `_global` 或
     *         `_global/bin`）—— 让 `npm install -g <pkg>`（用户脚本）的
     *         包直接按裸名可用；
     *   - `python` 引擎就绪时额外包含：
     *       · `uv tool install` 的 shim 目录（`<packages>/uv/bin`）；
     *       · uv managed Python 的 `bin` 目录（来自 `.uv-python.json` 记录的
     *         `executablePath` 的 dirname）。
     *
     * 结果带约 5 秒 TTL 缓存；`disableEngine` / `uninstallEngine` 主动失效。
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
            if (id === "bash") continue;

            const status = this.#status.read(id);
            if (status.state !== "ready") continue;
            const exePath = status.executablePath;
            if (!exePath) continue;

            let dir = dirname(exePath);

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

        // ── `nodejs` engine ready：npm 全局 env 同步 + 全局 bin 目录进 PATH ──
        //
        // 仅当 `nodejs` engine `enabled` 且 `state === "ready"` 时：
        //   ① `syncNpmProcessEnv()`：把 `npm_config_prefix` / `npm_config_cache`
        //      / `npm_config_registry` 同步到 `process.env`（尊重用户显式值）。
        //      - 让 `run_bash` / `run_node` 里的 `npm install -g` 落到
        //        `<packages>/npm/_global`，而不是默认 `~/.npm-global` / `/usr/local`；
        //      - 让 `npx <pkg>` 的 `_npx` 缓存落到 `<packages>/npm/_cache`，
        //        而不是 `~/.npm/_npx`（用户 home 污染）；
        //      - isChina 时把 `npm_config_registry` 指向镜像（与 impl.ts 一致）。
        //      该同步**幂等**（每次 getReadyBinDirs 调一次安全；TTL 5s 下最多 1 次/5s）。
        //   ② `npmGlobalBinDir()` 加入 PATH（Unix 下 `_global/bin`，Windows
        //      下 `_global`）—— 让 `npm install -g <pkg>` 后的裸名命令从
        //      shell / node 直接可用。目录不存在无害（POSIX PATH 语义忽略
        //      不存在的目录）；`syncNpmProcessEnv` 已顺手 mkdir。
        //
        // 注意：`impl.ts` 的 per-spec `npm install -g --prefix <spec-root>`
        // 走**命令行** `--prefix`（优先级高于 env var）→ 落点仍是
        // `<packages>/npm/<spec-id>`，本步同步不影响它。
        const nodejsEnabled = engines.nodejs?.enabled === true;
        if (nodejsEnabled) {
            const nodeStatus = this.#status.read("nodejs");
            if (nodeStatus.state === "ready") {
                try {
                    syncNpmProcessEnv();
                } catch (error) {
                    Logger.warn(
                        `[CodeRuntime] syncNpmProcessEnv 失败（忽略）：` +
                        `${errorMessage(error)}`,
                    );
                }
                try {
                    const npmBinDir = npmGlobalBinDir();
                    if (
                        npmBinDir &&
                        !isDegenerateBinDir(npmBinDir) &&
                        !seen.has(npmBinDir)
                    ) {
                        seen.add(npmBinDir);
                        dirs.push(npmBinDir);
                    }
                } catch (error) {
                    Logger.warn(
                        `[CodeRuntime] npmGlobalBinDir 计算失败（忽略）：` +
                        `${errorMessage(error)}`,
                    );
                }
            }
        }

        // ── `uv tool install` 的 shim 目录 + uv env 同步 + managed Python
        //    路径只读应用 ──
        //
        // 仅当 `python` engine `enabled` 且 `state === "ready"` 时：
        //   ① `UV_TOOL_BIN_DIR` = `codeRuntimePackageRoot("uv", "bin")`
        //      `uv tool install` 出来的工具的 shim。
        //   ② `syncUvProcessEnv()`：把 UV_* 路径类 env 同步到 `process.env`
        //      （`UV_PYTHON_INSTALL_DIR` / `UV_TOOL_BIN_DIR` / `UV_TOOL_DIR` 等，
        //      详见 python.runtime.ts 文件头）。
        //   ③ `applyPersistedPythonPath()`：**只读** `.uv-python.json` →
        //      命中则设 `process.env.UV_PYTHON=<abs>`；miss/invalid → 清掉
        //      UV_PYTHON 让 uv 走 `UV_PYTHON_INSTALL_DIR` 扫描（"以前的猜"）。
        //   ④ 把 ③ 返回的 managed Python 可执行文件所在 `bin` 目录补进 PATH。
        //      `UV_PYTHON_BIN_DIR`（= `<...>/python`）里 uv 默认只写版本化 shim
        //      （如 `python3.15`），不保证有 `python` / `python3` 无版本别名 →
        //      bash 等非 uv-provider 工具直接调 `python` 会落到系统 python /
        //      找不到。managed 解释器目录（`interpreters/<cpython-...>/bin`）
        //      里三份别名声齐全，补进 PATH 最稳。仅当 ③ 成功应用（且用户未
        //      显式覆盖 `UV_PYTHON`）时才加。
        //
        // ③ 是**只读**操作（用户原则："只在安装时记录"，运行期哪怕文件不
        // 存在也不"补救" —— 否则 runtime probe 结果一旦被 cwd / 环境劫持
        // 就会被永久固化、无法恢复）。
        //
        // 步骤 ③ 不应变慢：命中路径 = 1 次 `readFile` + 1 次 `fs.access`（无
        // spawn uv）；miss = 仅 ENOENT → 直接 clear → 不 probe。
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

                // **只读**：命中 → 设 UV_PYTHON 并返回 managed Python 绝对路径；
                // miss/invalid / 用户显式覆盖 → 返回 undefined 且清掉我们的 UV_PYTHON。
                // **不**会写持久化文件（唯一写入口是 pythonApplyPostExtract
                // 里 recordManagedPythonPath 的那一次）。
                //
                // 返回值用途：把 managed Python 的 `bin` 目录补进 PATH（见 ④）。
                try {
                    const managedPython =
                        await applyPersistedPythonPath();
                    if (managedPython) {
                        const pyBinDir = dirname(managedPython);
                        if (
                            pyBinDir &&
                            !isDegenerateBinDir(pyBinDir) &&
                            !seen.has(pyBinDir)
                        ) {
                            seen.add(pyBinDir);
                            dirs.push(pyBinDir);
                        }
                    }
                } catch (error) {
                    Logger.warn(
                        `[CodeRuntime] applyPersistedPythonPath 失败` +
                        `（忽略，uv 将走默认选择逻辑）：${errorMessage(error)}`,
                    );
                }
            }
        }

        this.#binDirsCache = {
            dirs,
            expiresAt: now + this.#BIN_DIRS_TTL_MS,
        };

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
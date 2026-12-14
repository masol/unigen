// packages/main/src/libs/packages/manager/impl.ts
//
// 包管理器适配层。每个 PackageManagerId 一个实现。
//
// 契约（只做“纯执行 + 解析”，不做状态 / 锁 / 节流）：
//   - install(spec)     ：安装（幂等；已装则不重装）
//   - uninstall(spec)   ：卸载（幂等）
//   - probe(spec)       ：返回“已装则返回版本 + 可执行绝对路径，否则 null”
//   - probeAll(specs)   ：可选，批量探测；缺省时由 manager 逐个 probe
//   - resolveManagerPath(spec)：定位管理器二进制（供 install 使用，含授权）
//
// 所有命令都走 `runCommand`（统一 timeout / stdin:ignore / 输出截断）。
//
// ── 本次改动：PATH 前置到 runtime bin ───────────────────────
//
// 历史 `uvEnv()` / `npmEnv()` 是以 `process.env` 为基底的**拷贝**，
// 只覆盖内部管理变量（`UV_INSTALL_DIR` / `npm_config_*`），没有把
// **本地 runtime 的 bin 目录**前置到 PATH。
//
// 这会导致两个具体问题：
//   1. `uv tool install` / `npm install` 期间，目标包可能通过 shell
//      脚本调用 `node` / `python` / `uv`；如果系统里恰好装了旧版
//      node / python，会被误用，破坏“isolated runtime”意图；
//   2. `npm install -g --prefix` 虽能指定安装目录，但**包自身的
//      lifecycle script**（`preinstall` / `postinstall`）依然会读 PATH
//      里的 `node`，无法绕过。
//
// 修复方式：给 `uvEnv(binDir?)` / `npmEnv(binDir?)` 增加可选 `binDir`；
// 调用点从 `resolveManagerPath*` 已解析出的 uv / npm 绝对路径取
// `dirname(...)` 作为 `binDir`，前置到 PATH 最前（**用户前置**）：
//
//   `PATH = <binDir> + delimiter + <原 PATH>`
//
// 前置理由：包管理器的目标 runtime 必须优先于系统 PATH 中的旧版本；
// 与 nvm / asdf / volta 的 "shim 前置" 策略一致。
//
// 为什么 `dirname(uv)` / `dirname(npm)` 就是 runtime bin：
//   - uv 交给包管理器安装到 `codeRuntimeDir("python", "bin")`，`uv` 自身
//     即在 `<python bin>/uv`（`UV_INSTALL_DIR` 已指向该目录）；
//   - npm 在官方 node 归档里位于 `<node-root>/bin/npm`（Unix）/ `<node-root>/npm.cmd`
//     （Windows），`dirname` 就是 node 所在目录。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { stableConfig } from "$libs/store/stable.js";
import {
    PYPI_INDEX,
    PYTHON_BUILD_STANDALONE_MIRROR,
} from "$libs/toolspec/programmatic/python.js";
import {
    codeRuntimeDir,
    codeRuntimePackageRoot,
    codeRuntimePythonInterpretersDir,
    codeRuntimeUvCacheDir,
} from "$libs/utils/sys/dir.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import type { CodeRuntimeEngineStatus } from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import type {
    PackageManagerId,
    PackageProgressReporter,
    PackageSpec,
} from "../types.js";

/** 单次 probe 的返回值。`null` = 未装。 */
export interface ProbeResult {
    version?: string;
    executablePath: string;
}

export interface PackageImpl {
    /** 该管理器约定的包根（install 的落点由管理器自己决定；这里给出统一前缀）。 */
    rootFor(spec: PackageSpec): string;
    /** 该管理器下“可执行文件”的绝对路径约定。 */
    executablePath(spec: PackageSpec): string;

    /**
     * 定位管理器二进制（**仅供 install 使用**）。
     *
     * 语义：**会触发授权**（runtime 未启用时走 `appLife.coderuntime` 的
     * 权限链）。只能在用户**明确表达安装意图**时调用（`install`）。
     *
     * **不要**在 `probe` / `probeAll` / `uninstall` 里调用本方法——那些场景
     * 是只读 / 幂等操作，不应弹权限窗。请使用模块级 `resolveManagerPathForRead`。
     */
    resolveManagerPath(spec: PackageSpec): Promise<string>;

    install(
        spec: PackageSpec,
        signal?: AbortSignal,
        onProgress?: PackageProgressReporter,
    ): Promise<void>;
    uninstall(spec: PackageSpec, signal?: AbortSignal): Promise<void>;

    /**
     * 探测**单个** spec 的已装状态。
     *
     * 返回 `null` 表示：**runtime 未就绪**（未启用 / 未装 / 已卸载），或
     * 「已就绪但该包没装」。**不允许抛错**：探测失败按未安装处理，但会写
     * **debug** 日志（不是 warn -- warn 是给"真错误"用的）。
     */
    probe(spec: PackageSpec, signal?: AbortSignal): Promise<ProbeResult | null>;

    /**
     * 批量探测多个 spec 的已装状态（可选）。
     *
     * 语义：**优于逐个 `probe`**。若实现者能通过「一次子进程」拿到
     * 全部 spec 的结果（例如 `uv tool list` 一次列全清单），应实现它；
     * 否则不实现，由 `PackageManager.listStatus` 退回逐个 `probe`。
     */
    probeAll?(
        specs: readonly PackageSpec[],
        signal?: AbortSignal,
    ): Promise<Map<string, ProbeResult | null>>;
}

function firstNonEmpty(list: readonly string[]): string | undefined {
    return list.map((s) => s.trim()).find(Boolean);
}

/**
 * 该包管理器依赖的 coderuntime 引擎。
 *
 * 语义：
 *   - `runtimeId`    ：`codeRuntime.engines[runtimeId]` 是用户需要启用的运行时；
 *   - `managerLabel` ：包管理器名，用于 error / purpose 文案；
 *   - `mainKey`      ：该引擎 `ReadyRuntime.executables` 中，`forInstall`
 *                      需要的可执行文件 key（uv / node）。
 */
interface RuntimeDependency {
    runtimeId: string;
    managerLabel: PackageManagerId;
    mainKey: string;
}

const RUNTIME_DEPS: Record<PackageManagerId, RuntimeDependency> = {
    uv: { runtimeId: "python", managerLabel: "uv", mainKey: "uv" },
    npm: { runtimeId: "nodejs", managerLabel: "npm", mainKey: "node" },
};

/**
 * 从 node 可执行文件路径反推 npm 可执行路径。
 *
 * `nodejs` spec 的归档（官方 node-v*-<os>-<arch>）布局：
 *   - Unix：`<root>/bin/node`，`<root>/bin/npm`（symlink）；
 *   - Windows：`<root>/node.exe`，`<root>/npm.cmd`。
 *
 * 若都不存在，抛错让上层转成可读错误。
 */
async function locateNpmFromNode(
    nodeExecutablePath: string,
): Promise<string> {
    const nodeDir = dirname(nodeExecutablePath);
    const isWin = process.platform === "win32";
    const candidates = isWin
        ? [
            join(nodeDir, "npm.cmd"),
            join(nodeDir, "bin", "npm.cmd"),
        ]
        : [
            join(nodeDir, "npm"),
            join(nodeDir, "bin", "npm"),
        ];

    for (const candidate of candidates) {
        try {
            const info = await fs.stat(candidate);
            if (info.isFile()) return candidate;
        } catch {
            // 不存在：继续下一个候选项。
        }
    }

    throw new Error(
        `nodejs 运行时缺少 npm（已检查 ${candidates.length} 处：${candidates.join(", ")}）。` +
        `请在「软件」页重新启用 nodejs 运行时以重新安装。`,
    );
}

/**
 * 「引擎的 primary executable 路径」→「包管理器可执行路径」的映射。
 *
 * 为什么用映射表：uv 的 primary 就是 uv 本身；npm 的 primary 是 node，
 * 需要反推同目录下的 npm。把「路径变换」与「路径获取」解耦后，
 * forRead / forInstall 两条路径可以共享同一套变换逻辑。
 */
const MANAGER_PATH_FROM_PRIMARY: Record<
    PackageManagerId,
    (primaryExecutablePath: string) => Promise<string>
> = {
    uv: async (primary) => primary,
    npm: locateNpmFromNode,
};

/**
 * **只读**路径解析：不触发授权、不触发磁盘自愈、不触发系统兜底。
 *
 * 语义：
 *   1. 用户显式配置 `spec.managerPath` → 直接用（用户自己负责）；
 *   2. 否则读 `appLife.coderuntime.getState(runtimeId)`：
 *      - 状态不是 `ready` → **返回 null**（= 未安装）；
 *      - 状态是 `ready` 但 `executablePath` 缺失 → 返回 null；
 *   3. 磁盘校验 `executablePath` 存在（防止"状态 ready 但文件被外部删除"）；
 *   4. 通过 `MANAGER_PATH_FROM_PRIMARY` 变换成管理器路径（uv 直通，npm 反推）；
 *      - 变换失败（npm 找不到）→ 返回 null。
 *
 * **不**调用 `assertReady` —— 因为 `assertReady` 语义是"尽力自愈"（磁盘
 * 自愈 + 系统运行时兜底），会在"文件被删"时探测系统已装的 uv/node，
 * **违背 packages 完全隔离于系统 PATH 的架构目标**。只读 status 是当前
 * 用户意图下**唯一正确**的方式。
 *
 * ── 关于 `appLife.coderuntime` getter 的局部 catch ─────────────
 *
 * `appLife.coderuntime` getter 在 service 未注入时**会抛错**（这是防
 * 静默拿到 `undefined` 的正确设计）。但 `probe` / `probeAll` / `uninstall`
 * 的契约是"**不允许抛错**，未就绪返回 null" —— 因此这里对 `getState`
 * 做一次**局部** catch：
 *   - 整个 catch 只包住 `getter + getState`（纯内存读）；
 *   - 不掩盖 `forInstall` 路径的真错误（那边**不** catch，让 service
 *     未注入 / 安装失败正常抛给调用方）；
 *   - 启动早期 / 单测环境 service 未注入是合理状态，视为「运行时未就绪」。
 *
 * toast / 日志策略：
 *   - 这里**不**打 warn（这是正常状态：用户没启用 python = 没装 uv = 没装 jq）；
 *   - service 未注入时打一条 `debug` 日志，便于启动时序排查；
 *   - 上层 `PackageManager.listStatus` 对 `probeAll` / `probe` 的 catch 才 warn。
 */
async function resolveManagerPathForRead(
    dep: RuntimeDependency,
    spec: PackageSpec,
): Promise<string | null> {
    if (spec.managerPath?.trim()) return spec.managerPath.trim();

    let status: CodeRuntimeEngineStatus | undefined;
    try {
        status = appLife.coderuntime.getState(dep.runtimeId);
    } catch (error) {
        Logger.debug(
            `[packages] appLife.coderuntime 尚未注入，视为 ${dep.runtimeId} 未就绪：` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
    }

    if (status?.state !== "ready" || !status.executablePath) {
        return null;
    }
    try {
        await fs.access(status.executablePath);
    } catch {
        return null;
    }

    try {
        return await MANAGER_PATH_FROM_PRIMARY[dep.managerLabel](
            status.executablePath,
        );
    } catch {
        // npm 反推失败（node 目录里没有 npm）：视为未就绪。
        return null;
    }
}

/**
 * 构造给用户的「本次要做什么」描述（展示在权限窗里）。
 *
 * 只在 `forInstall` 使用（会弹权限窗）。粒度刻意选「包名 + 管理器名」：
 *   - 用户最关心「装的是什么，通过什么工具装」；
 *   - 不展开完整 npm / uv spec 字符串（可能很长）。
 */
function buildPurpose(
    dep: RuntimeDependency,
    operation: "安装" | "卸载",
    spec: PackageSpec,
): string {
    return `${operation}软件包 ${spec.package}（通过 ${dep.managerLabel}）`;
}

/**
 * **会授权**的路径解析：用于 `install`（用户明确的安装意图）。
 *
 * 语义：
 *   1. 用户显式配置 `spec.managerPath` → 直接用；
 *   2. 否则 `appLife.coderuntime.ensureEngineReadyOrThrow(runtimeId, { purpose })`：
 *      - 已启用 + 已就绪 → 快路径立即返回；
 *      - 未启用 + 有项目 → 弹 config 权限窗（展示 purpose）→
 *                            写入 enabled=true → 触发安装 → 等就绪；
 *      - 未启用 + 无项目 → 抛错「请先打开项目」；
 *      - 用户拒绝 → 抛错；
 *   3. `assertReady(runtimeId)` 拿 `ReadyRuntime`；
 *   4. 取 `executables[mainKey]`（uv / node），经 `MANAGER_PATH_FROM_PRIMARY`
 *      变换出管理器路径。
 *
 * **不缓存**：
 *   - `ensureEngineReadyOrThrow` 内部已有 `isEngineEnabled && tryFastPath`
 *     快路径 + `#pending` Map 去重；
 *   - `assertReady` 内部读内存状态，成本极小；
 *   - 每次 `install` 都走完整链，重复调用不会重复下载（`#inflight` 去重）。
 *
 * **不 catch `appLife.coderuntime` 未注入错误**：这是用户明确安装意图的
 * 路径，service 缺失应当直接暴露，而不是静默降级为"未就绪"。
 */
async function resolveManagerPathForInstall(
    dep: RuntimeDependency,
    operation: "安装" | "卸载",
    spec: PackageSpec,
): Promise<string> {
    if (spec.managerPath?.trim()) return spec.managerPath.trim();

    await appLife.coderuntime.ensureEngineReadyOrThrow(dep.runtimeId, {
        purpose: buildPurpose(dep, operation, spec),
    });

    const runtime = await appLife.coderuntime.assertReady(dep.runtimeId);
    const primary = runtime.executables[dep.mainKey];
    if (!primary) {
        throw new Error(
            `[packages] ${dep.runtimeId} 运行时就绪但缺少可执行文件 "${dep.mainKey}"。` +
            `请重新启用该运行时。`,
        );
    }
    return MANAGER_PATH_FROM_PRIMARY[dep.managerLabel](primary);
}

/**
 * 把 `binDir` 前置到 PATH（幂等：不处理重复，用户可能确实需要）。
 *
 * 为什么不用 `path.delimiter` 之外的字符串：Windows 上是 `;`，POSIX
 * 是 `:`；跨平台正确性依赖 `path.delimiter`。
 */
function prependPath(env: NodeJS.ProcessEnv, binDir: string): void {
    if (!binDir) return;
    const prev = env.PATH ?? "";
    env.PATH = prev ? `${binDir}${delimiter}${prev}` : binDir;
}

/**
 * uv 环境变量。
 *
 * 用**工具级**目录，避免污染 `python` 引擎共享的 interpreter 目录。
 * 用户可能同时拥有 `python` 引擎（uv pip / uv venv）和“用 uv 装的 CLI
 * 工具”，混在一起以后升级 / 清理都更难。
 *
 * 本次改动：可选 `binDir` 前置到 PATH（来自 `dirname(uv)`），保证
 * `uv tool install` 期间的 shell / 脚本 / 依赖探测能看见**本地** uv
 * 所在的 runtime 目录，优先于系统 PATH 中的同名工具。
 */
function uvEnv(binDir?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (binDir) prependPath(env, binDir);

    env.UV_INSTALL_DIR = codeRuntimeDir("python", "bin");
    env.UV_PYTHON_INSTALL_DIR = codeRuntimePythonInterpretersDir();
    env.UV_CACHE_DIR = codeRuntimeUvCacheDir();

    if (stableConfig().get("isChina")) {
        const mirror = firstNonEmpty(PYTHON_BUILD_STANDALONE_MIRROR.china);
        if (mirror) env.UV_PYTHON_INSTALL_MIRROR = mirror;
        const index = firstNonEmpty(PYPI_INDEX.china);
        if (index) {
            env.UV_DEFAULT_INDEX = index;
            env.UV_INDEX_URL = index;
        }
    }
    return env;
}

/**
 * npm 环境变量（npm 的全局前缀走 `-g --prefix`，不依赖 env）。
 *
 * 本次改动：可选 `binDir` 前置到 PATH（来自 `dirname(npm)`），保证：
 *   - `npm install` / `npm ls` 子进程能看见**本地 node**；
 *   - 包自身 `preinstall / postinstall` 的 shebang 脚本能解析 `node`；
 *   - 系统 PATH 里的旧版 node 被优先级压制。
 */
function npmEnv(binDir?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (binDir) prependPath(env, binDir);

    env.npm_config_audit = "false";
    env.npm_config_fund = "false";
    env.npm_config_progress = "false";
    const reg = process.env.npm_config_registry;
    if (reg && reg.trim()) env.npm_config_registry = reg.trim();
    return env;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

// ── uv 专用工具函数 ──────────────────────────────────────────

/**
 * 解析 `uv tool list` 的 stdout，返回「包名 → 版本」。
 *
 * 输出形如：
 *   jq v1.7.1
 *   - jq
 *   - jq-bin
 *   ruff v0.5.0
 *   - ruff
 *
 * 顶层（无缩进）是包名 + 版本；`-` 开头是暴露的入口名。
 * 我们**只关心包名**（及其版本）：入口路径统一从 `UV_INSTALL_DIR` 推导。
 */
function parseUvToolList(
    stdout: string,
): Map<string, { version?: string }> {
    const out = new Map<string, { version?: string }>();
    for (const line of stdout.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith("-") || line.startsWith(" ")) continue;
        const m = line.match(/^(\S+)\s+v?(\S+)\s*$/);
        if (!m) continue;
        out.set(m[1]!, { version: m[2] });
    }
    return out;
}

/**
 * 从「spec」+「uv tool list 解析结果」组合出最终 ProbeResult。
 *
 * 三步：
 *   1. 包名匹配：`spec.package` 去 `@` / `==` 后与清单 key 命中；
 *   2. 入口存在：`UV_INSTALL_DIR/spec.executable(.exe)` 是文件；
 *   3. 版本：从清单里取（可能 undefined）。
 *
 * 关于入口目录：`uvEnv()` 无条件把 `UV_INSTALL_DIR` 设为
 * `codeRuntimeDir("python", "bin")`，因此这里直接引用该目录来表达
 * "入口落在 codeRuntimeDir 下"的意图，并避免为每个 spec 反复构造
 * `env` 副本。
 */
async function probeUvForSpec(
    spec: PackageSpec,
    entries: Map<string, { version?: string }>,
): Promise<ProbeResult | null> {
    const bare = spec.package.split("@")[0]!.split("==")[0]!;
    const entry = entries.get(bare) ?? entries.get(spec.package);
    if (!entry) return null;

    const installDir = codeRuntimeDir("python", "bin");
    const execName =
        process.platform === "win32"
            ? `${spec.executable}.exe`
            : spec.executable;
    const execPath = join(installDir, execName);
    try {
        const info = await fs.stat(execPath);
        if (!info.isFile()) return null;
    } catch {
        return null;
    }

    return { version: entry.version, executablePath: execPath };
}

const uvImpl: PackageImpl = {
    rootFor: (spec) => codeRuntimePackageRoot("uv", spec.id),
    executablePath(spec) {
        // uv 用 uv tool install 时把入口落到 `UV_INSTALL_DIR`（=python/bin）；
        // 我们不用 --prefix（会失去 uv 的“用户工具”语义），executablePath
        // 交给“探测 + `uv tool list` 解析”决定；rootFor 只用于落 state。
        return spec.executable;
    },
    async resolveManagerPath(spec) {
        // 走 install 场景的授权链（不缓存）。
        return resolveManagerPathForInstall(RUNTIME_DEPS.uv, "安装", spec);
    },
    async probe(spec) {
        // 只读路径：runtime 未就绪 → 直接返回 null，不授权、不打 warning。
        const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
        if (!uv) return null;
        const result = await runCommand({
            executable: uv,
            args: ["tool", "list"],
            cwd: process.cwd(),
            // 用 dirname(uv) 而不是固定 codeRuntimeDir：让"用户自定义
            // managerPath" 的场景也能把 uv 所在的 bin 前置到 PATH。
            env: uvEnv(dirname(uv)),
            timeoutMs: 30_000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            // debug 级：这是「uv 装好了，但 uv tool list 挂了」的真错误，
            // 值得记录。用 warn 是因为默认日志级别下 debug 看不到；但
            // 不会像原来那样被误认为「runtime 未启用」。
            Logger.warn(
                `[packages:uv] uv tool list 失败（exit=${result.exit_code}）：` +
                (result.stderr || result.stdout).trim(),
            );
            return null;
        }
        const entries = parseUvToolList(result.stdout);
        return probeUvForSpec(spec, entries);
    },
    async probeAll(specs, signal) {
        if (specs.length === 0) return new Map();

        // 按实际 uv 二进制分组：
        //   - 全部 spec 都没有自定义 `managerPath` 时，等价于"一次 `uv tool list`
        //     拿全清单"（`resolveManagerPathForRead` 对同一 runtime 返回同一路径）；
        //   - 若某些 spec 配了 `managerPath`（例如用户私有 uv），不同 uv 的
        //     `uv tool list` 输出可能不同，必须按路径分组、分别执行。
        //
        // 历史实现只用 `specs[0]` 的 managerPath 执行一次 `uv tool list`：
        // 当 `specs` 里存在**不同** managerPath（或部分有、部分没有）时，
        // 其余 spec 的探测结果会被错误地按 `specs[0]` 的路径解析 —— 是 bug。
        const groups = new Map<string, PackageSpec[]>();
        for (const spec of specs) {
            const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
            if (!uv) continue; // runtime 未就绪 → 保留默认 null
            const list = groups.get(uv) ?? [];
            list.push(spec);
            groups.set(uv, list);
        }

        const out = new Map<string, ProbeResult | null>();
        for (const spec of specs) out.set(spec.id, null);

        if (groups.size === 0) return out;

        await Promise.all(
            [...groups.entries()].map(async ([uv, group]) => {
                if (signal?.aborted) throw new Error("探测已取消。");
                const result = await runCommand({
                    executable: uv,
                    args: ["tool", "list"],
                    cwd: process.cwd(),
                    env: uvEnv(dirname(uv)),
                    timeoutMs: 30_000,
                    stdin: "ignore",
                });
                if (result.exit_code !== 0) {
                    Logger.warn(
                        `[packages:uv] uv tool list 失败（${uv}，exit=${result.exit_code}）：` +
                        (result.stderr || result.stdout).trim(),
                    );
                    return;
                }
                const entries = parseUvToolList(result.stdout);
                await Promise.all(
                    group.map(async (spec) => {
                        out.set(
                            spec.id,
                            await probeUvForSpec(spec, entries),
                        );
                    }),
                );
            }),
        );
        return out;
    },
    async install(spec, signal, onProgress) {
        // 安装走授权链（this.resolveManagerPath）。
        const uv = await this.resolveManagerPath(spec);
        onProgress?.({
            phase: "installing",
            message: `正在执行 uv tool install ${spec.package}…`,
            progress: 25,
        });
        const result = await runCommand({
            executable: uv,
            args: ["tool", "install", spec.package],
            cwd: process.cwd(),
            env: uvEnv(dirname(uv)),
            timeoutMs: DEFAULT_TIMEOUT_MS,
            stdin: "ignore",
        });
        if (signal?.aborted) throw new Error("安装已取消。");
        if (result.exit_code !== 0) {
            throw new Error(
                `uv tool install ${spec.package} 失败（exit=${result.exit_code}）：` +
                (result.stderr || result.stdout).trim(),
            );
        }
        onProgress?.({
            phase: "installing",
            message: `uv tool install ${spec.package} 已完成，准备校验…`,
            progress: 75,
        });
    },
    async uninstall(spec) {
        // 只读路径：runtime 未就绪 → 视为已装过 uv 但 uv 已不可用 → 幂等成功。
        // 这是一个合理语义：用户禁用 python 后想卸载 jq 包，包已经"不可用"，
        // uninstall 报"已卸载"不会误导。
        const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
        if (!uv) return;
        const result = await runCommand({
            executable: uv,
            args: ["tool", "uninstall", spec.package],
            cwd: process.cwd(),
            env: uvEnv(dirname(uv)),
            timeoutMs: 5 * 60 * 1000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            const text = `${result.stderr}\n${result.stdout}`;
            if (!/is not installed|not installed/i.test(text)) {
                throw new Error(
                    `uv tool uninstall ${spec.package} 失败：${text.trim()}`,
                );
            }
        }
    },
};

const npmImpl: PackageImpl = {
    rootFor: (spec) => codeRuntimePackageRoot("npm", spec.id),
    executablePath(spec) {
        const dir = codeRuntimePackageRoot("npm", spec.id);
        return process.platform === "win32"
            ? join(dir, "bin", `${spec.executable}.cmd`)
            : join(dir, "bin", spec.executable);
    },
    async resolveManagerPath(spec) {
        return resolveManagerPathForInstall(RUNTIME_DEPS.npm, "安装", spec);
    },
    async probe(spec) {
        const npm = await resolveManagerPathForRead(RUNTIME_DEPS.npm, spec);
        if (!npm) return null;
        const root = this.rootFor(spec);
        const result = await runCommand({
            executable: npm,
            args: [
                "ls",
                "-g",
                "--prefix",
                root,
                "--json",
                "--depth=0",
                spec.package,
            ],
            cwd: process.cwd(),
            env: npmEnv(dirname(npm)),
            timeoutMs: 30_000,
            stdin: "ignore",
        });
        try {
            const parsed = JSON.parse(result.stdout || "{}") as {
                dependencies?: Record<string, { version?: string }>;
            };
            const bare = spec.package.split("@")[0]!;
            const entry =
                parsed.dependencies?.[spec.package] ??
                parsed.dependencies?.[bare];
            if (!entry) return null;
            const execName =
                process.platform === "win32"
                    ? `${spec.executable}.cmd`
                    : spec.executable;
            const execPath = join(root, "bin", execName);
            try {
                const info = await fs.stat(execPath);
                if (!info.isFile()) return null;
            } catch {
                return null;
            }
            return {
                version: entry.version,
                executablePath: execPath,
            };
        } catch (error) {
            Logger.warn(
                `[packages:npm] 解析 ${spec.package} 的 ls 输出失败：` +
                `${error instanceof Error ? error.message : String(error)}`,
            );
            return null;
        }
    },
    // 不实现 probeAll：
    //   - 每个 spec 一个独立 prefix（rootFor），无法共享一次 npm ls；
    //   - 逐个 probe 与「一次 probeAll」成本等价，保留默认行为即可。
    async install(spec, _signal, onProgress) {
        const npm = await this.resolveManagerPath(spec);
        const root = this.rootFor(spec);
        await fs.mkdir(root, { recursive: true });
        onProgress?.({
            phase: "installing",
            message: `正在执行 npm install -g ${spec.package}…`,
            progress: 25,
        });
        const result = await runCommand({
            executable: npm,
            args: [
                "install",
                "-g",
                "--prefix",
                root,
                "--no-audit",
                "--no-fund",
                spec.package,
            ],
            cwd: process.cwd(),
            env: npmEnv(dirname(npm)),
            timeoutMs: DEFAULT_TIMEOUT_MS,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            throw new Error(
                `npm install -g ${spec.package} 失败（exit=${result.exit_code}）：` +
                (result.stderr || result.stdout).trim(),
            );
        }
        onProgress?.({
            phase: "installing",
            message: `npm install -g ${spec.package} 已完成，准备校验…`,
            progress: 75,
        });
    },
    async uninstall(spec) {
        const npm = await resolveManagerPathForRead(RUNTIME_DEPS.npm, spec);
        if (!npm) return;
        const root = this.rootFor(spec);
        const result = await runCommand({
            executable: npm,
            args: [
                "uninstall",
                "-g",
                "--prefix",
                root,
                "--no-audit",
                "--no-fund",
                spec.package,
            ],
            cwd: process.cwd(),
            env: npmEnv(dirname(npm)),
            timeoutMs: 5 * 60 * 1000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            const text = `${result.stderr}\n${result.stdout}`;
            if (!/not installed|not found/i.test(text)) {
                throw new Error(
                    `npm uninstall -g ${spec.package} 失败：${text.trim()}`,
                );
            }
        }
    },
};

export const PACKAGE_IMPLS: Record<PackageManagerId, PackageImpl> = {
    uv: uvImpl,
    npm: npmImpl,
};
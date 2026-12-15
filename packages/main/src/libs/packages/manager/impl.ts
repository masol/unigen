// packages/main/src/libs/packages/manager/impl.ts
//
// 包管理器适配层。每个 PackageManagerId 一个实现。
//
// 契约（只做“纯执行 + 解析”，不做状态 / 锁 / 节流）：
//   - install(spec)     ：安装（幂等；已装则不重装）
//   - uninstall(spec)   ：卸载（幂等）
//   - probe(spec)       ：返回“已装则返回版本 + 可执行绝对路径，否则 null”
//   - probeAll(specs)   ：可选，批量探测；缺省时由 manager 逐个 probe
//   - isInstalled(spec) ：快速、只读检查安装产物是否存在（启动清理用）
//   - resolveManagerPath(spec)：定位管理器二进制（供 install 使用，含授权）
//
// ── 入口探测策略（三级回退） ─────────────────────────────────
//
// 对一个 spec，`probe` 会依次尝试以下**入口候选**（前一个不存在才试下一个）：
//
//   1. `executableMap[process.platform]`  （平台显式覆盖；仅在配置了该平台时）
//   2. `spec.executable`                  （基础入口）
//   3. Windows：`spec.executable + .cmd / .ps1 / .bat`
//              （**仅当第 1 步未命中时**；显式覆盖不再猜后缀）
//
// 说明：
//   - 每个候选还要按管理器落点补后缀：
//       - uv：Windows 下自动追加 `.exe`（uv 安装的 CLI 在 Windows 上
//             永远是 `<name>.exe`）；
//       - npm：候选即为文件名，**不再补后缀**（basis 候选已经包含
//             `.cmd` / `.ps1` / `.bat` 的尝试）。
//   - 顺序严格遵循"越明确越优先"：
//         显式平台 > 基础 > 后缀启发式。
//   - 用户显式声明 `executableMap[win32] = "foo.ps1"` 时，**不再**尝试
//     `foo.ps1.cmd` / `foo.ps1.ps1` 这类脑残兜底。
//
// ── PATH 前置到 runtime bin ───────────────────────────────
//
// `uvEnv(binDir?)` / `npmEnv(binDir?)` 会把 `dirname(uv)` / `dirname(npm)`
// 前置到 PATH，保证包安装 / 脚本执行优先看到本地 runtime。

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
    /** 命中的可执行文件**绝对路径**。 */
    executablePath: string;
    /**
     * 命中的入口形态（供日志 / 上层提示）：
     *   - "explicit" → `executableMap[platform]` 命中；
     *   - "base"     → `spec.executable` 命中；
     *   - "suffix"   → Windows 后缀自动补齐命中。
     *
     * 上层可据此判断"是否需要包一层 PowerShell"等策略性问题；
     * 当前 packages 层不做这层包装，只把事实如实上报。
     */
    via: "explicit" | "base" | "suffix";
}

export interface PackageImpl {
    rootFor(spec: PackageSpec): string;

    /**
     * 只供**展示 / 日志**使用；**不要**拿它来判定"是否装成功"。
     * 判定必须走 `probe`（会按三级回退）。
     */
    executablePath(spec: PackageSpec): string;

    /**
     * 快速、只读检查安装产物是否存在。
     *
     * 用于启动时清理 `_state.json` 中的失效记录：
     *   - **不**调用包管理器二进制；
     *   - **不**触发授权；
     *   - 失败时不抛错（由调用方保守保留记录）。
     *
     * 语义上等价于 `probe(spec).then(Boolean).catch(() => false)`，
     * 但**不应**调用 probe —— probe 会跑子进程；启动清理阶段
     * runtime 可能尚未就绪，跑子进程只会返回 null 而误删记录。
     */
    isInstalled(spec: PackageSpec): Promise<boolean>;

    resolveManagerPath(spec: PackageSpec): Promise<string>;

    install(
        spec: PackageSpec,
        signal?: AbortSignal,
        onProgress?: PackageProgressReporter,
    ): Promise<void>;
    uninstall(spec: PackageSpec, signal?: AbortSignal): Promise<void>;

    probe(spec: PackageSpec, signal?: AbortSignal): Promise<ProbeResult | null>;

    probeAll?(
        specs: readonly PackageSpec[],
        signal?: AbortSignal,
    ): Promise<Map<string, ProbeResult | null>>;
}

function firstNonEmpty(list: readonly string[]): string | undefined {
    return list.map((s) => s.trim()).find(Boolean);
}

async function fileExists(path: string): Promise<boolean> {
    try {
        const info = await fs.stat(path);
        return info.isFile();
    } catch {
        return false;
    }
}

function bareUvPackageName(pkg: string): string {
    return pkg.split("==")[0]!.split("@")[0]!;
}

function bareNpmPackageName(pkg: string): string {
    // `@scope/name@4` → `@scope/name`；`tsx@4` → `tsx`；
    // `@scope/name` → `@scope/name`；`tsx` → `tsx`。
    const at = pkg.lastIndexOf("@");
    return at > 0 ? pkg.slice(0, at) : pkg;
}

// ─────────────────────────────────────────────────────────────
// 入口候选解析（uv / npm 共用）
// ─────────────────────────────────────────────────────────────

/** Windows 下按优先级尝试的后缀列表（仅当未显式覆盖时使用）。 */
const WINDOWS_EXECUTABLE_SUFFIXES = [".cmd", ".ps1", ".bat"] as const;

type ExecutableVia = "explicit" | "base" | "suffix";

interface ExecutableCandidate {
    name: string;
    via: ExecutableVia;
}

/**
 * 生成某 spec 在**当前平台**下的可执行文件名候选列表，按优先级排序。
 *
 * 规则：
 *   1. explicit  ：`spec.executableMap?.[process.platform]`（若存在）
 *   2. base      ：`spec.executable`
 *   3. suffix    ：Windows 下 `spec.executable + .cmd / .ps1 / .bat`
 *                  （**仅当第 1 步未命中时**；显式覆盖意味着"用户要的
 *                  就是这个文件名"，不再做后缀猜测）
 *
 * Linux / macOS 不加后缀：POSIX 不会自动补后缀；即使 `foo.sh` 存在，
 * 直接调用 `foo` 才是正确入口。若确实要 `foo.sh`，用户必须在
 * `executableMap.linux` / `executableMap.darwin` 里显式声明。
 */
function executableCandidates(spec: PackageSpec): ExecutableCandidate[] {
    const out: ExecutableCandidate[] = [];
    const seen = new Set<string>();

    const explicit = spec.executableMap?.[process.platform]?.trim();
    if (explicit && !seen.has(explicit)) {
        out.push({ name: explicit, via: "explicit" });
        seen.add(explicit);
    }

    const base = spec.executable?.trim();
    if (base && !seen.has(base)) {
        out.push({ name: base, via: "base" });
        seen.add(base);
    }

    if (process.platform === "win32" && explicit) {
        // 用户显式声明了 Windows 入口 → 不再猜后缀。
        // 继续猜可能命中一个名字相似的旧文件，掩盖用户意图。
        return out;
    }

    if (process.platform === "win32" && base) {
        const hasKnownSuffix = WINDOWS_EXECUTABLE_SUFFIXES.some((s) =>
            base.endsWith(s),
        );
        if (!hasKnownSuffix) {
            for (const suffix of WINDOWS_EXECUTABLE_SUFFIXES) {
                const candidate = `${base}${suffix}`;
                if (seen.has(candidate)) continue;
                out.push({ name: candidate, via: "suffix" });
                seen.add(candidate);
            }
        }
    }

    return out;
}

/**
 * 在给定目录下，按候选顺序找到第一个存在的可执行文件。
 *
 * - `transformName`：给候选名补后缀（uv 在 Windows 补 `.exe`；npm 不补）；
 * - 严格 `fileExists`（不依赖 `X_OK`：Windows 下无 X_OK 概念，
 *   `stat.isFile()` 足够）；
 * - 返回第一个命中的 `{ name, via, path }`；未命中返回 null。
 */
async function resolveExecutable(
    spec: PackageSpec,
    dir: string,
    transformName: (name: string) => string,
): Promise<{ name: string; via: ExecutableVia; path: string } | null> {
    const candidates = executableCandidates(spec);
    for (const candidate of candidates) {
        const fileName = transformName(candidate.name);
        const path = join(dir, fileName);
        if (await fileExists(path)) {
            return { name: candidate.name, via: candidate.via, path };
        }
    }
    return null;
}

// ─────────────────────────────────────────────────────────────
// 运行时依赖 + 管理器路径解析
// ─────────────────────────────────────────────────────────────

interface RuntimeDependency {
    runtimeId: string;
    managerLabel: PackageManagerId;
    mainKey: string;
}

const RUNTIME_DEPS: Record<PackageManagerId, RuntimeDependency> = {
    uv: { runtimeId: "python", managerLabel: "uv", mainKey: "uv" },
    npm: { runtimeId: "nodejs", managerLabel: "npm", mainKey: "node" },
};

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
        `nodejs 运行时缺少 npm（已检查 ${candidates.length} 处：${candidates.join(
            ", ",
        )}）。` +
        `请在「软件」页重新启用 nodejs 运行时以重新安装。`,
    );
}

const MANAGER_PATH_FROM_PRIMARY: Record<
    PackageManagerId,
    (primaryExecutablePath: string) => Promise<string>
> = {
    uv: async (primary) => primary,
    npm: locateNpmFromNode,
};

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
            `[packages] appLife.coderuntime 尚未注入，视为 ${dep.runtimeId
            } 未就绪：${error instanceof Error ? error.message : String(error)
            }`,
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
        return null;
    }
}

function buildPurpose(
    dep: RuntimeDependency,
    operation: "安装" | "卸载",
    spec: PackageSpec,
): string {
    return `${operation}软件包 ${spec.package}（通过 ${dep.managerLabel}）`;
}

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

function prependPath(env: NodeJS.ProcessEnv, binDir: string): void {
    if (!binDir) return;
    const prev = env.PATH ?? "";
    env.PATH = prev ? `${binDir}${delimiter}${prev}` : binDir;
}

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

// ─────────────────────────────────────────────────────────────
// uv 专用辅助
// ─────────────────────────────────────────────────────────────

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
 * 用 uv 的候选栈探测一个 spec。
 *
 * 与旧实现的差异：
 *   - 旧实现固定 `spec.executable + .exe`，只认一个名字；
 *   - 新实现用 `resolveExecutable` 走三级回退；
 *   - 命中后返回 `via`，供上层区分"用户显式写了 .ps1"与"我们猜的"。
 */
async function probeUvForSpec(
    spec: PackageSpec,
    entries: Map<string, { version?: string }>,
): Promise<ProbeResult | null> {
    const bare = bareUvPackageName(spec.package);
    const entry = entries.get(bare) ?? entries.get(spec.package);
    if (!entry) return null;

    const installDir = codeRuntimeDir("python", "bin");
    const hit = await resolveExecutable(spec, installDir, (name) =>
        process.platform === "win32" ? `${name}.exe` : name,
    );
    if (!hit) return null;

    return {
        version: entry.version,
        executablePath: hit.path,
        via: hit.via,
    };
}

const uvImpl: PackageImpl = {
    rootFor: (spec) => codeRuntimePackageRoot("uv", spec.id),

    /**
     * 仅用于展示 / 日志；判定成功请用 `probe`。
     * 保守返回"基础入口"（Windows 补 `.exe`），不代表实际存在的路径。
     */
    executablePath(spec) {
        const name =
            spec.executableMap?.[process.platform]?.trim() ||
            spec.executable;
        const fileName =
            process.platform === "win32" && !name.endsWith(".exe")
                ? `${name}.exe`
                : name;
        return join(codeRuntimeDir("python", "bin"), fileName);
    },

    /**
     * 启动清理用：只看"候选链里是否有一个真实文件"。
     * - **不**跑 `uv tool list`（runtime 未就绪时它只会失败）；
     * - 只要有一个候选文件存在，就认为"记录仍然有效"。
     *
     * 这**不**证明包能启动（比如只装了 `.cmd` shim 但 node 挂了）——
     * 但启动清理的目标就是"删除入口文件都没有的死亡记录"，
     * 而非保证运行。真正"能否跑起来"由 `probe` + MCP 侧负责。
     */
    async isInstalled(spec) {
        const installDir = codeRuntimeDir("python", "bin");
        const candidates = executableCandidates(spec);
        for (const candidate of candidates) {
            const fileName =
                process.platform === "win32" && !candidate.name.endsWith(".exe")
                    ? `${candidate.name}.exe`
                    : candidate.name;
            if (await fileExists(join(installDir, fileName))) return true;
        }
        return false;
    },

    async resolveManagerPath(spec) {
        return resolveManagerPathForInstall(RUNTIME_DEPS.uv, "安装", spec);
    },

    async probe(spec) {
        const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
        if (!uv) return null;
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
                `[packages:uv] uv tool list 失败（exit=${result.exit_code
                }）：` + (result.stderr || result.stdout).trim(),
            );
            return null;
        }
        const entries = parseUvToolList(result.stdout);
        return probeUvForSpec(spec, entries);
    },

    async probeAll(specs, signal) {
        if (specs.length === 0) return new Map();

        const groups = new Map<string, PackageSpec[]>();
        for (const spec of specs) {
            const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
            if (!uv) continue;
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
                        `[packages:uv] uv tool list 失败（${uv}，exit=${result.exit_code
                        }）：` +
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
                `uv tool install ${spec.package} 失败（exit=${result.exit_code
                }）：` + (result.stderr || result.stdout).trim(),
            );
        }
        onProgress?.({
            phase: "installing",
            message: `uv tool install ${spec.package} 已完成，准备校验…`,
            progress: 75,
        });
    },

    async uninstall(spec) {
        const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
        if (!uv) return;
        const result = await runCommand({
            executable: uv,
            args: ["tool", "uninstall", bareUvPackageName(spec.package)],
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

// ─────────────────────────────────────────────────────────────
// npm
// ─────────────────────────────────────────────────────────────

function npmExecutablePathFor(spec: PackageSpec, name: string): string {
    const dir = codeRuntimePackageRoot("npm", spec.id);
    return process.platform === "win32"
        ? join(dir, "bin", name)
        : join(dir, "bin", name);
}

const npmImpl: PackageImpl = {
    rootFor: (spec) => codeRuntimePackageRoot("npm", spec.id),

    executablePath(spec) {
        const name =
            spec.executableMap?.[process.platform]?.trim() ||
            spec.executable;
        return npmExecutablePathFor(spec, name);
    },

    async isInstalled(spec) {
        const dir = join(codeRuntimePackageRoot("npm", spec.id), "bin");
        const candidates = executableCandidates(spec);
        for (const candidate of candidates) {
            if (await fileExists(join(dir, candidate.name))) return true;
        }
        return false;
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
            const bare = bareNpmPackageName(spec.package);
            const entry =
                parsed.dependencies?.[spec.package] ??
                parsed.dependencies?.[bare];
            if (!entry) return null;

            const binDir = join(root, "bin");
            const hit = await resolveExecutable(spec, binDir, (name) => name);
            if (!hit) return null;

            return {
                version: entry.version,
                executablePath: hit.path,
                via: hit.via,
            };
        } catch (error) {
            Logger.warn(
                `[packages:npm] 解析 ${spec.package} 的 ls 输出失败：` +
                `${error instanceof Error
                    ? error.message
                    : String(error)
                }`,
            );
            return null;
        }
    },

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
                `npm install -g ${spec.package} 失败（exit=${result.exit_code
                }）：` + (result.stderr || result.stdout).trim(),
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
                bareNpmPackageName(spec.package),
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
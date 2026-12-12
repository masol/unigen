// packages/main/src/libs/packages/manager/impl.ts
//
// 包管理器适配层。每个 PackageManagerId 一个实现。
//
// 契约（只做“纯执行 + 解析”，不做状态 / 锁 / 节流）：
//   - install(spec)     ：安装（幂等；已装则不重装）
//   - uninstall(spec)   ：卸载（幂等）
//   - probe(spec)       ：返回“已装则返回版本 + 可执行绝对路径，否则 null”
//   - resolveManagerPath()：定位管理器二进制（uv / npm）
//
// 所有命令都走 `runCommand`（统一 timeout / stdin:ignore / 输出截断）。
//
// 【resolveManagerPath 的缓存与路径优先级】
//
//   历史实现里 `resolveManagerPath` 每次都调 `findSystemExecutable`：
//     - `findSystemExecutable` 会遍历 PATH + 常见系统目录（Linux 上 40+ 个
//       目录），每个目录 1 次 `fs.stat` + 1 次 `fs.access(X_OK)`；
//     - `PackageManager.listStatus` 又对每个 spec 并发调一次 `probe`，
//       于是 `listStatus` 一次会跑 N 次 `findSystemExecutable`（N = spec 数）；
//     - 用户在 UI 里点一次「刷新」、切一次 tab、发生一次 code-runtime 任务
//       完成事件，都会触发一遍，累计的磁盘 IO 会随「已安装软件数」线性放大。
//   表现：首屏 + 每次刷新时日志里 `[CodeRuntime] 检测到系统安装的 npm`
//   与 `[CodeRuntime] 未检测到系统安装的 uv` 成对出现（一个 uv spec 一次、
//   一个 npm spec 一次）。
//
//   本次修复两件事：
//   1) **进程内缓存**：`uv` / `npm` 的绝对路径在一次会话内稳定（用户改
//      `spec.managerPath` 属罕见事件；此时会另开缓存 key）。缓存成功结果，
//      **不缓存失败结果**——用户可能刚装完 uv 后立即重试。
//   2) **优先查 coderuntime 的安装位置**：用户通过 Settings → 软件 →
//      Python → 启用 → 安装，`uv` 会落到 `codeRuntimeDir("python")/bin/uv`。
//      历史实现只查系统 PATH，于是"本地已装 uv 却去扫系统" —— 既慢又
//      反直觉。新增「先查 coderuntime 已知安装位置」的快速路径，命中即
//      返回；未命中才退到 `findSystemExecutable`。
//
//   为什么 `npm` 不加 coderuntime 路径：
//     当前 `nodejs` spec 只安装 `node` 单可执行文件，`npm` 依赖系统安装
//     （`nodejs` 归档里 node 是真实二进制，npm 是它的符号链接，但 spec
//     未把 npm 作为独立 executable 声明）。等 `nodejs` spec 添加 npm 后，
//     再在此处补对应路径即可；当前保留「只查系统」的语义。

import { findSystemExecutable } from "$libs/coderuntime/system.js";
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
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type {
    PackageManagerId,
    PackageProgressReporter,
    PackageSpec,
} from "../types.js";

export interface PackageImpl {
    /** 该管理器约定的包根（install 的落点由管理器自己决定；这里给出统一前缀）。 */
    rootFor(spec: PackageSpec): string;
    /** 该管理器下“可执行文件”的绝对路径约定。 */
    executablePath(spec: PackageSpec): string;

    resolveManagerPath(spec: PackageSpec): Promise<string>;

    install(
        spec: PackageSpec,
        signal?: AbortSignal,
        onProgress?: PackageProgressReporter,
    ): Promise<void>;
    uninstall(spec: PackageSpec, signal?: AbortSignal): Promise<void>;

    /**
     * 探测已装版本。
     *
     * 返回 `null` 表示“尚未安装到该管理器的用户级路径”；返回 `string` 表示
     * 版本描述（可为 `unknown`）。**不允许抛错**：探测失败按未安装处理，
     * 但会写日志。
     */
    probe(spec: PackageSpec, signal?: AbortSignal): Promise<{
        version?: string;
        executablePath: string;
    } | null>;
}

function firstNonEmpty(list: readonly string[]): string | undefined {
    return list.map((s) => s.trim()).find(Boolean);
}

/**
 * `resolveManagerPath` 的进程内缓存。
 *
 * key 的构造：`<manager>:<spec.managerPath ?? "">`。
 *   - 同一 manager 且未显式配置 `managerPath` → 共享一个缓存（常见情况）；
 *   - 用户为特定 spec 配置了 `managerPath`（如"项目私有 uv"）→ 单独 key，
 *     不与其它 spec 共享，避免污染。
 *
 * 值语义：
 *   - `string`（Promise）：缓存命中直接复用；**不缓存 null / 失败**——
 *     失败不写缓存，用户重试时会重新 resolve。
 *   - 并发 caller 之间通过 `Promise` 去重：`resolveManagerPath` 首次进入时
 *     会创建并写入缓存位；后续同步进入的 caller 拿到同一个 promise。
 *
 * 失效：
 *   - 进程内不主动失效。管理器路径在一次会话内稳定；
 *   - 若用户「启用 → 安装 uv → uv 未安装前调 packages.ensure」，会先失败一次；
 *     用户重试（或下一次 ensure）会重新 resolve（因为上次失败没进缓存）。
 *
 * 为什么用 Promise 缓存而不是「值缓存 + 时间戳」：
 *   - 没有时效语义需求（路径本身长期稳定）；
 *   - 并发去重是刚需（listStatus 对 N 个 spec 并发 probe），Promise 天然做到。
 */
const resolveManagerPathCache = new Map<string, Promise<string>>();

function cacheKey(manager: PackageManagerId, spec: PackageSpec): string {
    return `${manager}:${spec.managerPath?.trim() ?? ""}`;
}

/**
 * uv 环境变量。
 *
 * 用**工具级**目录，避免污染 `python` 引擎共享的 interpreter 目录。
 * 用户可能同时拥有 `python` 引擎（uv pip / uv venv）和“用 uv 装的 CLI 工具”，
 * 混在一起以后升级 / 清理都更难。
 */
function uvEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    env.UV_INSTALL_DIR = codeRuntimeDir("python", "bin");
    env.UV_PYTHON_INSTALL_DIR = codeRuntimePythonInterpretersDir();
    env.UV_CACHE_DIR = codeRuntimeUvCacheDir();

    // 包管理器级不继承 spec.managerPath（那应该是工具路径，不是环境变量）；
    // 中国区镜像与 toolspec/programmatic/python.ts 保持一份来源，避免漂移。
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

/** npm 环境变量（npm 的全局前缀走 `-g --prefix`，不依赖 env）。 */
function npmEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // 关闭 npm 自身的审计 / 资助提示；对 CLI 工具安装没意义。
    env.npm_config_audit = "false";
    env.npm_config_fund = "false";
    env.npm_config_progress = "false";
    // 中国区下若配置了 registry 也能用；未配置走 npm 默认。
    const reg = process.env.npm_config_registry;
    if (reg && reg.trim()) env.npm_config_registry = reg.trim();
    return env;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 检查路径是否是文件（可执行性交给调用方 / execa 的 spawn 去校验）。
 *
 * 语义保守：只 stat 到 `isFile()` 即视为"存在"。`X_OK` 校验放在
 * `findSystemExecutable` 里做，因为那里的候选来自 PATH、可信度更高；
 * 而 coderuntime 安装目录是我们自己写的，路径本身来自 spec/目录约定，
 * 不需要额外 X_OK 检查。
 */
async function pathIsFile(target: string): Promise<boolean> {
    try {
        const info = await fs.stat(target);
        return info.isFile();
    } catch {
        return false;
    }
}

/**
 * 在 coderuntime 的已知安装位置中查找 uv。
 *
 * 用户通过 Settings → 软件 → Python → 启用 → 安装，uv 落到
 * `codeRuntimeDir("python")/bin/uv`（Unix）或 `codeRuntimeDir("python")/uv.exe`
 * （Windows，取决于归档布局）。这里按「最可能命中的顺序」列出候选：
 *   - Unix：`<root>/bin/uv`（PyPA wheel 与 uv installer 的默认落点）；
 *   - Windows：`<root>/uv.exe`（uv 官方 zip 布局）/ `<root>/bin/uv.exe`（兜底）。
 *
 * 未命中返回 null；命中返回绝对路径。
 */
async function locateUvInCoderuntime(): Promise<string | null> {
    const root = codeRuntimeDir("python");
    const isWin = process.platform === "win32";
    const candidates = isWin
        ? [join(root, "uv.exe"), join(root, "bin", "uv.exe")]
        : [join(root, "bin", "uv"), join(root, "uv")];
    for (const candidate of candidates) {
        if (await pathIsFile(candidate)) {
            Logger.log(
                `[packages:uv] 使用 coderuntime 已安装的 uv：${candidate}`,
            );
            return candidate;
        }
    }
    return null;
}

const uvImpl: PackageImpl = {
    rootFor: (spec) => codeRuntimePackageRoot("uv", spec.id),
    executablePath(spec) {
        // uv 用 `uv tool install` 时把入口落到 `<UV_INSTALL_DIR>`（=python/bin）；
        // 但 `UV_INSTALL_DIR` 又是项目共享，如果我们把 `uv tool install --prefix`
        // 指向包根，那会失去 uv 的“用户工具”语义。
        //
        // 决断：**不用** `--prefix`，让 uv 按用户级 tool 安装；executablePath 交
        // 给“探测 + `uv tool list` 解析”决定；rootFor 只用于落 state / 记录。
        // 这样多版本 / 复用都交给 uv 自己管理，我们只负责“启动前确保存在”。
        return spec.executable;
    },
    async resolveManagerPath(spec) {
        if (spec.managerPath?.trim()) return spec.managerPath.trim();

        const key = cacheKey("uv", spec);
        const cached = resolveManagerPathCache.get(key);
        if (cached) return cached;

        // 未命中缓存：创建 promise 并同步写入缓存位，让并发 caller 共享。
        // 注意：这里**不**缓存失败 —— promise 失败后从缓存里删掉，让用户
        // 重试时走完整 resolve。
        const promise = (async (): Promise<string> => {
            // ① 先查 coderuntime 的已知安装位置（用户通过 UI 装的 uv）。
            const local = await locateUvInCoderuntime();
            if (local) return local;

            // ② 再查系统 PATH（用户全局安装的 uv）。
            const p = await findSystemExecutable({
                binaryNames:
                    process.platform === "win32"
                        ? ["uv.exe", "uv"]
                        : ["uv"],
                logLabel: "uv",
            });
            if (!p) {
                throw new Error(
                    "未找到 uv。请先启用并安装 Python 运行时（uv 是含在 python 工具里的）。",
                );
            }
            return p;
        })();

        // 成功 → 保留缓存；失败 → 从缓存删除（下次重试会重新 resolve）。
        promise.catch(() => {
            // 仅当缓存里仍是本次 promise 时才删 —— 防止后续并发写入
            // （理论上 session 内不变，但保持防御性）。
            if (resolveManagerPathCache.get(key) === promise) {
                resolveManagerPathCache.delete(key);
            }
        });

        resolveManagerPathCache.set(key, promise);
        return promise;
    },
    async probe(spec) {
        const uv = await this.resolveManagerPath(spec);
        // `uv tool list` 是唯一权威来源；--show-extras 无意义，不要加。
        const result = await runCommand({
            executable: uv,
            args: ["tool", "list"],
            cwd: process.cwd(),
            env: uvEnv(),
            timeoutMs: 30_000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            Logger.warn(
                `[packages:uv] uv tool list 失败：${result.stderr || result.stdout}`,
            );
            return null;
        }
        // uv tool list 输出形如：
        //   jq v1.7.1
        //   - jq-bin
        //   ruff v0.5.0
        // 顶层是一个包名（无缩进），其下 `-` 开头的是暴露的入口名。
        const lines = result.stdout.split(/\r?\n/);
        let current: string | null;
        let version: string | undefined;
        const installDir =
            uvEnv().UV_INSTALL_DIR ?? codeRuntimeDir("python", "bin");
        for (const line of lines) {
            if (!line) continue;
            if (line.startsWith("-") || line.startsWith(" ")) {
                // 入口行；忽略
                continue;
            }
            const m = line.match(/^(\S+)\s+v?(\S+)\s*$/);
            if (m) {
                current = m[1] ?? null;
                version = m[2];
                // 判断 spec.package 是否是“裸包名”还是“spec==ver”；
                // 裸包名 / SPEC 与 uv tool list 的包名一一对应。
                const expected = spec.package.split("@")[0]!.split("==")[0]!;
                if (current === expected || current === spec.package) {
                    // 入口存在性：uv 把可执行文件放进 UV_INSTALL_DIR；
                    // Windows 还要 .exe。
                    const execName =
                        process.platform === "win32"
                            ? `${spec.executable}.exe`
                            : spec.executable;
                    const execPath = join(installDir, execName);
                    try {
                        await fs.access(execPath);
                    } catch {
                        // 包在但入口缺失（uv 允许包名 / 入口名不一致）：
                        // 视为未装，交给 ensure 重新安装 / 修正 spec。
                        return null;
                    }
                    return {
                        version,
                        executablePath: execPath,
                    };
                }
            }
        }
        return null;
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
            env: uvEnv(),
            timeoutMs: DEFAULT_TIMEOUT_MS,
            stdin: "ignore",
        });
        if (signal?.aborted) {
            throw new Error("安装已取消。");
        }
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
        const uv = await this.resolveManagerPath(spec);
        const result = await runCommand({
            executable: uv,
            args: ["tool", "uninstall", spec.package],
            cwd: process.cwd(),
            env: uvEnv(),
            timeoutMs: 5 * 60 * 1000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            // uv tool uninstall 对“没装”的退出码是 1；这里按幂等处理——只在
            // 明显不是“未安装”的场景下抛错。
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
        if (spec.managerPath?.trim()) return spec.managerPath.trim();

        const key = cacheKey("npm", spec);
        const cached = resolveManagerPathCache.get(key);
        if (cached) return cached;

        const promise = (async (): Promise<string> => {
            // npm 依赖 node；用系统 npm（node 引擎会把 npm 放到自己的 bin
            // 目录里，但这条路径对 packages 层不可见——这是刻意的：packages
            // 不依赖 coderuntime 的安装结果，允许用户使用系统 node 的 npm。
            // 若未来 nodejs spec 把 npm 作为独立 executable 声明，可在此处
            // 补 `locateNpmInCoderuntime()` 优先路径。
            const p = await findSystemExecutable({
                binaryNames:
                    process.platform === "win32"
                        ? ["npm.cmd", "npm.exe", "npm"]
                        : ["npm"],
                logLabel: "npm",
            });
            if (!p) {
                throw new Error(
                    "未找到 npm。请安装 Node.js / 或启用并安装 Node.js 运行时。",
                );
            }
            return p;
        })();

        promise.catch(() => {
            if (resolveManagerPathCache.get(key) === promise) {
                resolveManagerPathCache.delete(key);
            }
        });

        resolveManagerPathCache.set(key, promise);
        return promise;
    },
    async probe(spec) {
        const npm = await this.resolveManagerPath(spec);
        // `npm ls -g --prefix <root> --json <package>` 输出结构化清单；
        // 用 `--json` 解析比读 stdout 更稳。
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
            env: npmEnv(),
            timeoutMs: 30_000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            // 未安装时 npm 也返回 1；读 JSON 里的 dependencies 才能区分。
        }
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
                await fs.access(execPath);
            } catch {
                // 包在但入口缺失（npm 允许 bin 名不匹配）：视为未装。
                return null;
            }
            return {
                version: entry.version,
                executablePath: execPath,
            };
        } catch (error) {
            Logger.warn(
                `[packages:npm] 解析 ${spec.package} 的 ls 输出失败：${error instanceof Error ? error.message : String(error)}`,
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
            env: npmEnv(),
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
        const npm = await this.resolveManagerPath(spec);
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
            env: npmEnv(),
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
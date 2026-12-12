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
        const p = await findSystemExecutable({
            binaryNames:
                process.platform === "win32" ? ["uv.exe", "uv"] : ["uv"],
            logLabel: "uv",
        });
        if (!p) {
            throw new Error(
                "未找到 uv。请先启用并安装 Python 运行时（uv 是含在 python 工具里的）。",
            );
        }
        return p;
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
        // npm 依赖 node；用系统 npm（node 引擎会把 npm 放到自己的 bin 目录里，
        // 但这条路径对 packages 层不可见——这是刻意的：packages 不依赖 coderuntime
        // 的安装结果，允许用户使用系统 node 的 npm。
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
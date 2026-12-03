// packages/main/src/libs/coderuntime/engines/bash.ts
//
// Bash 运行时引擎。
//
// 平台策略：
//   - Linux / macOS：直接探测系统 bash；没有托管下载。若找不到 bash，
//     提示用户安装（极罕见，几乎所有发行版都自带）。
//   - Windows x86/x64：下载 MSYS2 便携归档（tar.xz），解压后通过
//     `msys2_shell.cmd` 提供 POSIX 兼容的 bash。国内网络自动替换 pacman
//     镜像并执行 `pacman -Syy`。
//   - Windows ARM：没有内置源。用户自行安装 MSYS2（x64 版本可通过
//     模拟运行）后，`detectSystemExecutable()` 会在常见目录 / PATH /
//     环境变量中探测到并直接使用。
//
// 安装失败的兜底：`manager` 会调用 `detectSystemExecutable()`，因此
// “先尝试托管安装，失败后复用本地 MSYS2”是自动完成的。
//
// 关于符号链接：MSYS2 基础归档中的链接通常是 Cygwin 风格的普通文件
// （由 msys-2.0.dll 解释），因此这里保持项目默认的 Windows 策略
// （不开启 `getExtractAllowSymlinks`）。如果未来发现归档包含真实 tar
// 符号链接且解压缺失，需要单独评估放行与权限问题。

import { stableConfig } from "$libs/store/stable.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { EngineRuntimeHandler, PostExtractContext } from "../types.js";
import {
    MSYS2_DIST_BASE,
    MSYS2_MIRRORLIST_MINGW,
    MSYS2_MIRRORLIST_MSYS,
    resolveMsys2Asset,
} from "./bash.reg.js";
import { findSystemExecutable } from "./system.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function pathExists(target: string): Promise<boolean> {
    return fs.access(target).then(() => true, () => false);
}

/** Windows 上常见的 MSYS2 安装目录。 */
const MSYS2_COMMON_ROOTS = [
    "C:\\msys64",
    "C:\\msys32",
    "C:\\Program Files\\msys64",
    "C:\\Program Files\\msys32",
];

/**
 * 在 Windows 上查找本地 MSYS2。
 *
 * 顺序：
 *   1. `MSYS2_ROOT` / `MSYS2_HOME` 环境变量（便于自定义安装位置）；
 *   2. 常见安装目录；
 *   3. PATH 中的 `msys2_shell.cmd`。
 */
async function findSystemMsys2(): Promise<string | null> {
    for (const key of ["MSYS2_ROOT", "MSYS2_HOME"]) {
        const root = process.env[key]?.trim();
        if (!root) continue;
        const shell = join(root, "msys2_shell.cmd");
        if (await pathExists(shell)) {
            Logger.log(`[CodeRuntime] 通过 ${key} 检测到 MSYS2：${shell}`);
            return shell;
        }
    }

    for (const root of MSYS2_COMMON_ROOTS) {
        const shell = join(root, "msys2_shell.cmd");
        if (await pathExists(shell)) {
            Logger.log(`[CodeRuntime] 在常见目录检测到 MSYS2：${shell}`);
            return shell;
        }
    }

    return findSystemExecutable({
        binaryNames: ["msys2_shell.cmd"],
        logLabel: "MSYS2",
    });
}

/**
 * 解析 MSYS2 应使用的 MSYSTEM 环境。
 *
 * - 优先 `mingw64`（x64 默认）；
 * - 其次 `mingw32`（i686 默认）；
 * - 都没有时退回 `msys2`（纯 MSYS 环境）。
 *
 * 工具层与验证逻辑共用此函数，避免两处判断不一致。
 */
export async function resolveMsys2Environment(
    msys2Root: string,
): Promise<"mingw64" | "mingw32" | "msys2"> {
    if (await pathExists(join(msys2Root, "mingw64"))) return "mingw64";
    if (await pathExists(join(msys2Root, "mingw32"))) return "mingw32";
    return "msys2";
}

/**
 * 在解压目录内查找 `msys2_shell.cmd`。
 *
 * 先检查最常见的 `msys64/msys2_shell.cmd`，未命中再做有界 BFS。
 */
async function findMsys2Shell(
    rootDir: string,
    signal?: AbortSignal,
): Promise<string | null> {
    const common = join(rootDir, "msys64", "msys2_shell.cmd");
    if (await pathExists(common)) return common;

    const expected = "msys2_shell.cmd";
    const maxDepth = 3;
    const maxEntries = 5_000;
    let visited = 0;
    let level: string[] = [rootDir];

    for (
        let depth = 0;
        depth <= maxDepth && level.length > 0;
        depth += 1
    ) {
        const nextLevel: string[] = [];

        for (const dir of level) {
            if (signal?.aborted) return null;

            let entries;
            try {
                entries = await fs.readdir(dir, { withFileTypes: true });
            } catch {
                continue;
            }

            entries.sort((a, b) => a.name.localeCompare(b.name));

            for (const entry of entries) {
                visited += 1;
                if (visited > maxEntries) {
                    Logger.warn(
                        `[CodeRuntime] 定位 MSYS2 已扫描 ${maxEntries} 个条目，放弃扫描。`,
                    );
                    return null;
                }

                const fullPath = join(dir, entry.name);
                if (
                    entry.isFile() &&
                    entry.name.toLowerCase() === expected
                ) {
                    return fullPath;
                }
                if (entry.isDirectory() && depth < maxDepth) {
                    nextLevel.push(fullPath);
                }
            }
        }

        level = nextLevel;
    }

    return null;
}

export interface PackageManagerInfo {
    /** 包管理器命令名，例如 apt-get / dnf / pacman / brew。 */
    name: string;
    /** 安装包的示例命令，使用 `<package>` 占位。 */
    installCommand: string;
    /** 更新包索引的示例命令（可选）。 */
    updateIndexCommand?: string;
    /** 搜索包的示例命令（可选）。 */
    searchCommand?: string;
}

let packageManagerPromise: Promise<PackageManagerInfo | null> | undefined;

const LINUX_PACKAGE_MANAGERS: ReadonlyArray<{
    binary: string;
    info: PackageManagerInfo;
}> = [
        {
            binary: "apt-get",
            info: {
                name: "apt-get",
                installCommand: "apt-get install -y <package>",
                updateIndexCommand: "apt-get update",
                searchCommand: "apt-cache search <keyword>",
            },
        },
        {
            binary: "dnf",
            info: {
                name: "dnf",
                installCommand: "dnf install -y <package>",
                updateIndexCommand: "dnf check-update",
                searchCommand: "dnf search <keyword>",
            },
        },
        {
            binary: "pacman",
            info: {
                name: "pacman",
                installCommand: "pacman -S --noconfirm <package>",
                updateIndexCommand: "pacman -Syu --noconfirm",
                searchCommand: "pacman -Ss <keyword>",
            },
        },
        {
            binary: "zypper",
            info: {
                name: "zypper",
                installCommand: "zypper install -y <package>",
                updateIndexCommand: "zypper refresh",
                searchCommand: "zypper search <keyword>",
            },
        },
        {
            binary: "apk",
            info: {
                name: "apk",
                installCommand: "apk add <package>",
                updateIndexCommand: "apk update",
                searchCommand: "apk search <keyword>",
            },
        },
        {
            binary: "yum",
            info: {
                name: "yum",
                installCommand: "yum install -y <package>",
                updateIndexCommand: "yum makecache",
                searchCommand: "yum search <keyword>",
            },
        },
    ];

const MACOS_PACKAGE_MANAGERS: ReadonlyArray<{
    binary: string;
    info: PackageManagerInfo;
}> = [
        {
            binary: "brew",
            info: {
                name: "brew",
                installCommand: "brew install <package>",
                updateIndexCommand: "brew update",
                searchCommand: "brew search <keyword>",
            },
        },
        {
            binary: "port",
            info: {
                name: "port",
                installCommand: "port install <package>",
                updateIndexCommand: "port selfupdate",
                searchCommand: "port search <keyword>",
            },
        },
    ];

/**
 * 探测当前平台可用的包管理器。
 *
 * - Windows 上运行的是 MSYS2 bash，包管理器固定为 pacman，无需探测；
 * - Linux / macOS 按常见顺序探测，结果缓存在模块级 Promise 中，
 *   整个进程生命周期只探测一次。
 *
 * 该结果用于生成工具描述，让 Agent 不必在运行时再自行探测。
 */
export async function detectPackageManager(): Promise<PackageManagerInfo | null> {
    if (!packageManagerPromise) {
        packageManagerPromise = (async () => {
            if (process.platform === "win32") {
                return {
                    name: "pacman",
                    installCommand: "pacman -S --noconfirm <package>",
                    updateIndexCommand: "pacman -Syu --noconfirm",
                    searchCommand: "pacman -Ss <keyword>",
                };
            }

            const candidates = process.platform === "darwin"
                ? MACOS_PACKAGE_MANAGERS
                : LINUX_PACKAGE_MANAGERS;

            for (const candidate of candidates) {
                const found = await findSystemExecutable({
                    binaryNames: [candidate.binary],
                    logLabel: `包管理器 ${candidate.binary}`,
                });
                if (found) return candidate.info;
            }

            Logger.warn(
                `[CodeRuntime] 未在 ${process.platform} 上探测到常见包管理器。`,
            );
            return null;
        })().catch((error: unknown) => {
            Logger.warn(
                `[CodeRuntime] 探测包管理器失败：${errorMessage(error)}`,
            );
            return null;
        });
    }
    return packageManagerPromise;
}

/**
 * 构造执行 MSYS2 shell 命令的参数。
 *
 * 非 Windows 或可执行文件不是 `msys2_shell.cmd` 时返回 `null`，
 * 调用方应回退到普通 `bash -lc` / `bash --version`。
 *
 * `-here` 是关键：没有它时 MSYS2 会把工作目录切到用户 home，
 * 导致工具层传入的 cwd 失效。
 */
export async function buildMsys2ShellArgs(
    executablePath: string,
    command: string,
): Promise<string[] | null> {
    if (process.platform !== "win32") return null;
    if (basename(executablePath).toLowerCase() !== "msys2_shell.cmd") {
        return null;
    }
    const msys2Root = dirname(executablePath);
    const env = await resolveMsys2Environment(msys2Root);
    return ["-defterm", "-no-start", "-here", `-${env}`, "-c", command];
}

export class BashRuntime implements EngineRuntimeHandler {
    static readonly id = "bash" as const;

    readonly id = BashRuntime.id;

    hasDefaultArchive(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): boolean {
        return platform === "win32" && resolveMsys2Asset(platform, arch) != null;
    }

    async detectSystemExecutable(): Promise<string | null> {
        if (process.platform === "win32") {
            return findSystemMsys2();
        }
        return findSystemExecutable({
            binaryNames: ["bash"],
            logLabel: "bash",
        });
    }

    getMissingRuntimeMessage(): string {
        if (process.platform === "win32") {
            if (process.arch === "arm64") {
                return (
                    "当前平台（win32-arm64）没有内置的 MSYS2 下载源。" +
                    "请自行安装 MSYS2（https://www.msys2.org/）并确保 " +
                    "msys2_shell.cmd 可被检测到（常见目录、PATH 或 MSYS2_ROOT 环境变量），" +
                    "然后重启应用并重新启用 bash 运行时。"
                );
            }
            return (
                "未检测到可用的 MSYS2（或系统版本验证失败）。" +
                "请检查网络后重试，或自行安装 MSYS2 并将其加入 PATH，" +
                "也可以在 codeRuntime.engines.bash.archiveUrl 配置自定义下载源。"
            );
        }
        return (
            "未检测到系统安装的 bash。请安装 bash 并确保其在 PATH 中后重新启用。"
        );
    }

    getDefaultArchiveUrls(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string[] | undefined {
        const asset = resolveMsys2Asset(platform, arch);
        if (!asset) return undefined;

        const inChina = stableConfig().get("isChina");
        const bases = inChina
            ? [...MSYS2_DIST_BASE.china, ...MSYS2_DIST_BASE.official]
            : [...MSYS2_DIST_BASE.official];

        return bases.map((base) => `${base}${asset.filename}`);
    }

    getDefaultExecutableRelativePath(
        platform: NodeJS.Platform,
    ): string | undefined {
        return platform === "win32" ? "msys2_shell.cmd" : "bash";
    }

    async locateExecutable(ctx: {
        rootDir: string;
        signal?: AbortSignal;
    }): Promise<string | null> {
        if (process.platform !== "win32") return null;
        return findMsys2Shell(ctx.rootDir, ctx.signal);
    }

    async applyPostExtract(ctx: PostExtractContext): Promise<void> {
        if (process.platform !== "win32") return;
        if (ctx.signal?.aborted) return;

        const msys2Root = dirname(ctx.executablePath);
        const pacmanDir = join(msys2Root, "etc", "pacman.d");
        if (!(await pathExists(pacmanDir))) {
            Logger.warn(
                `[CodeRuntime] MSYS2 目录结构异常：未找到 ${pacmanDir}，跳过镜像配置。`,
            );
            return;
        }

        if (!stableConfig().get("isChina")) return;

        // 写入 MSYS 镜像。
        const msysMirror = join(pacmanDir, "mirrorlist.msys");
        try {
            await fs.writeFile(msysMirror, MSYS2_MIRRORLIST_MSYS, "utf8");
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 写入 ${msysMirror} 失败：${errorMessage(error)}`,
            );
        }

        // 写入 MINGW 镜像。
        //
        // 不同 MSYS2 版本使用 `mirrorlist.mingw` / `mirrorlist.mingw32` /
        // `mirrorlist.mingw64`；同一份内容（使用 `$repo` 变量）对三者都适用，
        // 因此对存在的具体文件一并写入，确保 pacman.conf 的 Include 生效。
        const mingwMirrorNames = [
            "mirrorlist.mingw",
            "mirrorlist.mingw32",
            "mirrorlist.mingw64",
        ];
        for (const name of mingwMirrorNames) {
            const file = join(pacmanDir, name);
            if (name !== "mirrorlist.mingw" && !(await pathExists(file))) {
                continue;
            }
            try {
                await fs.writeFile(file, MSYS2_MIRRORLIST_MINGW, "utf8");
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] 写入 ${file} 失败：${errorMessage(error)}`,
                );
            }
        }
        Logger.log(`[CodeRuntime] 已写入 MSYS2 国内镜像配置：${pacmanDir}`);

        // 刷新 pacman 索引。失败只警告：bash 本身已经可用，不应因为
        // 镜像索引问题让整个运行时安装失败。
        const result = await execa(
            ctx.executablePath,
            ["-defterm", "-no-start", "-msys2", "-c", "pacman -Syy"],
            {
                reject: false,
                windowsHide: true,
                timeout: 180_000,
                cancelSignal: ctx.signal,
            },
        );
        if (result.exitCode !== 0) {
            Logger.warn(
                `[CodeRuntime] MSYS2 pacman -Syy 失败（exit=${result.exitCode}）：` +
                `${(result.stderr || result.stdout).trim()}`,
            );
        } else {
            Logger.log("[CodeRuntime] MSYS2 pacman -Syy 完成。");
        }
    }

    async verifyExecutable(
        executablePath: string,
        ctx: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<string> {
        const timeoutMs =
            ctx.timeoutMs ?? (process.platform === "win32" ? 30_000 : 15_000);

        const msysArgs = await buildMsys2ShellArgs(
            executablePath,
            "bash --version",
        );
        const args = msysArgs ?? ["--version"];

        const result = await execa(executablePath, args, {
            reject: false,
            windowsHide: true,
            timeout: timeoutMs,
            cancelSignal: ctx.signal,
        });
        if (result.exitCode !== 0) {
            throw new Error(
                `bash --version 失败：${result.stderr || result.stdout || "未知错误"}`,
            );
        }
        const output = (result.stdout || result.stderr).trim();
        if (!output) {
            throw new Error("bash --version 无输出");
        }
        const firstLine = output.split(/\r?\n/)[0]?.trim();

        // 预热包管理器探测，使工具描述在注册时可直接使用缓存结果。
        await detectPackageManager();

        Logger.log(`[CodeRuntime] bash 就绪：${firstLine}`);
        return firstLine ?? "bash";
    }
}
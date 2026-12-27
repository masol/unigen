// packages/main/src/libs/toolspec/programmatic/bash.runtime.ts
//
// Bash（MSYS2）运行时 hook 与命令行适配。
//
// 保留原因：
//   - MSYS2 的 shell 参数（-defterm -no-start -here ...）无法用通用 argv 模板表达；
//   - pacman 镜像写入是副作用（写文件 + 执行 pacman），JSON 只负责触发；
//   - `detectPackageManager` 依赖平台探测（PATH + 常见目录），保留在代码里。
//
// 【关于 MSYS2 的 PATH 继承 —— 已改为 env 途径，不再动 argv】
//
//   上一轮曾尝试在 `run_bash` 的 command 里前置一段 `export PATH='…':"$PATH"; `
//   （配合 `msys2BuildCommandArgs` 一起喂给 `msys2_shell.cmd` 的 `-c "<cmd>"`）。
//   这个方案失败，根因是两处：
//
//   1. **cmd.exe 引号层**：`"…":"$PATH"` 里内层那对 `"` 会让 cmd.exe 认为外层
//      `-c "…"` 的引号**提前结束** → `$PATH"; <cmd>` 变成碎片 → 命令被破坏；
//   2. **即使引号没炸**，问题（`/etc/profile` 会把 execa 注入的 PATH 洗掉）
//      的正确解法本来就**不该**是我们的 export hack —— `msys2_shell.cmd`
//      已经给了 `-use-full-path` 这个官方开关，而它的实现**就是一行**
//      `set MSYS2_PATH_TYPE=inherit`。
//
//   **最终方案**：
//     - `bashSpec.exec.env` 内置了 `MSYS2_PATH_TYPE: "inherit"` →
//       `msys2_shell.cmd` 的 `setlocal` 原样透传 → bash → `/etc/profile`
//       读到 → 从 `ORIGINAL_PATH`（含 `runCommand` 层 prepend 的 manager
//       dirs）合并回 PATH；
//     - **完全不动 argv**（我们只透传 `-defterm -no-start -here -<env>
//       -c "<command>"` 原样给 `msys2_shell.cmd`，由它自己处理）；
//     - 上一轮加的 `buildMsys2PathExportForRunBash` / `toMsysPath` / `shQuote`
//       / `buildMsysPathExportPrefix` 等辅助函数**已删除**（死代码 + 引号层
//       隐患）。

import { stableConfig } from "$libs/store/stable.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import { promises as fs, statSync } from "node:fs";
import { release as osRelease } from "node:os";
import {
    basename,
    dirname,
    isAbsolute,
    join,
    resolve as resolvePath,
} from "node:path";
import { findSystemExecutable } from "../../coderuntime/system.js";
import type { PostExtractContext } from "../../coderuntime/types.js";
import {
    MSYS2_MIRRORLIST_MINGW,
    MSYS2_MIRRORLIST_MSYS,
} from "./bash.js";

async function pathExists(target: string): Promise<boolean> {
    return fs.access(target).then(() => true, () => false);
}

export async function resolveMsys2Environment(
    msys2Root: string,
): Promise<"mingw64" | "mingw32" | "msys2"> {
    if (await pathExists(join(msys2Root, "mingw64"))) return "mingw64";
    if (await pathExists(join(msys2Root, "mingw32"))) return "mingw32";
    return "msys2";
}

/**
 * 构造 MSYS2 shell 参数。
 *
 * 只有可执行文件 basename 恰为 `msys2_shell.cmd` 时才生效，允许 bash 用
 * 系统/其它 shell（其它 basename 时返回 null，让调用方回退到 `bash -lc`）。
 */
export async function msys2BuildShellArgs(
    executablePath: string,
): Promise<string[] | null> {
    if (process.platform !== "win32") return null;
    if (basename(executablePath).toLowerCase() !== "msys2_shell.cmd") {
        return null;
    }
    const env = await resolveMsys2Environment(dirname(executablePath));
    return ["-defterm", "-no-start", "-here", `-${env}`];
}

/**
 * 与 `msys2BuildShellArgs` 配套的完整命令构造（`-c command` 后缀）。
 */
export async function msys2BuildCommandArgs(
    executablePath: string,
    command: string,
): Promise<string[] | null> {
    const prefix = await msys2BuildShellArgs(executablePath);
    if (!prefix) return null;
    return [...prefix, "-c", command];
}

// ── Package manager 探测（未改） ─────────────────────────────────

export interface PackageManagerInfo {
    name: string;
    installCommand: string;
    updateIndexCommand?: string;
    searchCommand?: string;
}

let packageManagerPromise: Promise<PackageManagerInfo | null> | undefined;

const LINUX_PACKAGE_MANAGERS = [
    { binary: "apt-get", info: { name: "apt-get", installCommand: "apt-get install -y <package>", updateIndexCommand: "apt-get update", searchCommand: "apt-cache search <keyword>" } },
    { binary: "dnf", info: { name: "dnf", installCommand: "dnf install -y <package>", updateIndexCommand: "dnf check-update", searchCommand: "dnf search <keyword>" } },
    { binary: "pacman", info: { name: "pacman", installCommand: "pacman -S --noconfirm <package>", updateIndexCommand: "pacman -Syu --noconfirm", searchCommand: "pacman -Ss <keyword>" } },
    { binary: "zypper", info: { name: "zypper", installCommand: "zypper install -y <package>", updateIndexCommand: "zypper refresh", searchCommand: "zypper search <keyword>" } },
    { binary: "apk", info: { name: "apk", installCommand: "apk add <package>", updateIndexCommand: "apk update", searchCommand: "apk search <keyword>" } },
    { binary: "yum", info: { name: "yum", installCommand: "yum install -y <package>", updateIndexCommand: "yum makecache", searchCommand: "yum search <keyword>" } },
] as const;

const MACOS_PACKAGE_MANAGERS = [
    { binary: "brew", info: { name: "brew", installCommand: "brew install <package>", updateIndexCommand: "brew update", searchCommand: "brew search <keyword>" } },
    { binary: "port", info: { name: "port", installCommand: "port install <package>", updateIndexCommand: "port selfupdate", searchCommand: "port search <keyword>" } },
] as const;

/** Windows 上 MSYS2 内的包管理器（固定，无探测分支）。 */
const MSYS2_PACKAGE_MANAGER_INFO: PackageManagerInfo = {
    name: "pacman",
    installCommand: "pacman -S --noconfirm <package>",
    updateIndexCommand: "pacman -Syu --noconfirm",
    searchCommand: "pacman -Ss <keyword>",
};

export async function detectPackageManager(): Promise<PackageManagerInfo | null> {
    if (!packageManagerPromise) {
        packageManagerPromise = (async () => {
            if (process.platform === "win32") {
                return MSYS2_PACKAGE_MANAGER_INFO;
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
                `[toolspec:bash] 未在 ${process.platform} 上探测到常见包管理器。`,
            );
            return null;
        })().catch((error: unknown) => {
            Logger.warn(
                `[toolspec:bash] 探测包管理器失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
            return null;
        });
    }
    return packageManagerPromise;
}

// ── 面向 LLM 的「本机环境」简介（run_bash description 用） ──────
//
// 目的：让 LLM 一眼看清目标机器（OS / 架构 / 包管理器），避免写脚本时：
//   - 用错路径语法（`/c/Users/...` vs `/home/...`）；
//   - 猜错包管理器（apt / dnf / pacman / brew）；
//   - 混淆架构（x64 vs arm64 的二进制 / 镜像名）。
//
// 【为什么新增 `detectPackageManagerSync` 而不复用 async 版】
//   `tool-factory.ts#createToolsFromSpec`（生成 ToolDefinition 描述时）
//   是**同步**函数；`detectPackageManager` 里的 `findSystemExecutable` 走
//   `fs.stat` / `fs.access`（async）→ 无法在同步上下文中 await。
//
//   因此新增同步版：只在 PATH + 常见安装目录里做 `statSync`，**复用相同的
//   候选表**（`LINUX_PACKAGE_MANAGERS` / `MACOS_PACKAGE_MANAGERS`）、**复用
//   MSYS2 判定的常量**（`MSYS2_PACKAGE_MANAGER_INFO`）。module 级缓存
//   保证首次扫描成本只付一次（随后记）——与 async 版 memoize 语义一致。
//   `findSystemExecutable` 里的"可执行权限"判定对比 async 版略粗（只
//   `isFile()`），但这里只是给 LLM 的提示，不是正确性依赖。

let packageManagerSyncCache: { value: PackageManagerInfo | null } | null = null;

function collectSyncSearchDirs(): string[] {
    const sep = process.platform === "win32" ? ";" : ":";
    const fromEnv = (process.env.PATH ?? "")
        .split(sep)
        .map((s) => s.trim().replace(/^"(.*)"$/, "$1"))
        .filter((s) => s.length > 0 && isAbsolute(s));

    const extra =
        process.platform === "darwin"
            ? ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"]
            : process.platform === "linux"
                ? ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/snap/bin"]
                : [];

    const seen = new Set<string>();
    const out: string[] = [];
    for (const dir of [...fromEnv, ...extra]) {
        const normalized = resolvePath(dir);
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        out.push(normalized);
    }
    return out;
}

function fileExistsSync(target: string): boolean {
    try {
        return statSync(target).isFile();
    } catch {
        return false;
    }
}

function findPackageManagerSync(): PackageManagerInfo | null {
    if (process.platform === "win32") {
        return MSYS2_PACKAGE_MANAGER_INFO;
    }
    const candidates =
        process.platform === "darwin"
            ? MACOS_PACKAGE_MANAGERS
            : LINUX_PACKAGE_MANAGERS;
    const dirs = collectSyncSearchDirs();
    for (const candidate of candidates) {
        for (const dir of dirs) {
            if (fileExistsSync(join(dir, candidate.binary))) {
                return candidate.info;
            }
        }
    }
    return null;
}

/**
 * 同步版包管理器探测（供 `buildBashSystemBrief` 使用）。
 *
 * 首次调用执行一次 `statSync` 扫描（PATH + 常见安装目录），之后读缓存。
 */
export function detectPackageManagerSync(): PackageManagerInfo | null {
    if (!packageManagerSyncCache) {
        packageManagerSyncCache = { value: findPackageManagerSync() };
    }
    return packageManagerSyncCache.value;
}

function osLabel(): string {
    switch (process.platform) {
        case "win32":
            return "Windows";
        case "darwin":
            return "macOS";
        case "linux":
            return "Linux";
        case "freebsd":
            return "FreeBSD";
        default:
            return process.platform;
    }
}

function archLabel(): string {
    // Node `process.arch` 常见值：x64 / arm64 / ia32 / arm / ppc64 / s390x。
    // 括号给出常见的体系结构别称（LLM 更容易对应 `uname -m` 的输出）。
    const alias: Record<string, string> = {
        x64: "x86_64",
        arm64: "aarch64",
        ia32: "x86",
        arm: "armv7",
    };
    const a = alias[process.arch];
    return a ? `${process.arch} (${a})` : process.arch;
}

let bashSystemBriefCache: string | undefined;

/**
 * 面向 LLM 的「本机环境」简介（`run_bash` description 里的 `${sys.brief}`）。
 *
 * 输出 1 段，力求精简（LLM 阅读成本敏感）：
 *   - OS 名称 + 内核 / 系统版本；
 *   - 架构（Node `process.arch` + 常见别称）；
 *   - bash 提供方式（Windows → MSYS2；其它 → 系统 bash）；
 *   - 本机包管理器；给「安装 / 更新索引 / 搜索」命令。
 *
 * 内容稳定（OS / arch 不变，包管理器有 module 级缓存），因此本函数
 * 也做一次 module 级缓存，避免每次 tool 注册时重复执行 `os.release()`
 * 这类系统调用。
 */
export function buildBashSystemBrief(): string {
    if (bashSystemBriefCache !== undefined) return bashSystemBriefCache;

    const os = osLabel();
    const arch = archLabel();
    const rel = osRelease();

    if (process.platform === "win32") {
        bashSystemBriefCache =
            `OS=${os} ${rel}，arch=${arch}。` +
            `Windows 上 bash 由 MSYS2 提供（POSIX 语法；路径形如 \`/c/Users/...\`）。` +
            `MSYS2 内的包用 \`pacman -S --noconfirm <pkg>\`（索引更新 \`pacman -Syu\`，` +
            `搜索 \`pacman -Ss <kw>\`）。` +
            `Windows 系统级运行时（Node.js / Python 等）请优先用本应用的内置工具（已在 PATH）。`;
        return bashSystemBriefCache;
    }

    const pm = detectPackageManagerSync();
    if (pm) {
        const parts = [
            `安装：\`${pm.installCommand}\``,
            pm.updateIndexCommand ? `更新索引：\`${pm.updateIndexCommand}\`` : undefined,
            pm.searchCommand ? `搜索：\`${pm.searchCommand}\`` : undefined,
        ].filter((x): x is string => Boolean(x));
        bashSystemBriefCache =
            `OS=${os} ${rel}，arch=${arch}，系统 bash（\`bash -lc\`）。` +
            `本机包管理器：${pm.name} —— ${parts.join("，")}。`;
        return bashSystemBriefCache;
    }

    bashSystemBriefCache =
        `OS=${os} ${rel}，arch=${arch}，系统 bash（\`bash -lc\`）。` +
        `未在 PATH 中探测到常见包管理器（apt-get / dnf / pacman / zypper / apk / yum / brew）。`;
    return bashSystemBriefCache;
}

// ── MSYS2 postExtract（未改） ───────────────────────────────────

export async function msys2ApplyPostExtract(
    ctx: PostExtractContext,
): Promise<void> {
    if (process.platform !== "win32") return;
    if (ctx.signal?.aborted) return;

    const msys2Root = dirname(ctx.executablePath);
    const pacmanDir = join(msys2Root, "etc", "pacman.d");
    if (!(await pathExists(pacmanDir))) {
        Logger.warn(
            `[toolspec:msys2] 目录结构异常：未找到 ${pacmanDir}，跳过镜像配置。`,
        );
        return;
    }

    if (!stableConfig().get("isChina")) return;

    const msysMirror = join(pacmanDir, "mirrorlist.msys");
    try {
        await fs.writeFile(msysMirror, MSYS2_MIRRORLIST_MSYS, "utf8");
    } catch (error) {
        Logger.warn(
            `[toolspec:msys2] 写入 ${msysMirror} 失败：${error instanceof Error ? error.message : String(error)
            }`,
        );
    }

    const mingwMirrorNames = [
        "mirrorlist.mingw",
        "mirrorlist.mingw32",
        "mirrorlist.mingw64",
    ];
    for (const name of mingwMirrorNames) {
        const file = join(pacmanDir, name);
        if (name !== "mirrorlist.mingw" && !(await pathExists(file))) continue;
        try {
            await fs.writeFile(file, MSYS2_MIRRORLIST_MINGW, "utf8");
        } catch (error) {
            Logger.warn(
                `[toolspec:msys2] 写入 ${file} 失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }
    Logger.log(`[toolspec:msys2] 已写入国内镜像配置：${pacmanDir}`);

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
            `[toolspec:msys2] pacman -Syy 失败（exit=${result.exitCode}）：` +
            `${(result.stderr || result.stdout).trim()}`,
        );
    }
}

/** 供 `code.ts` 的 `executeTestCode` 使用：如果指定的 executable 是
 * MSYS2，用完整命令构造执行测试。 */
export async function runMsys2VersionTest(
    executablePath: string,
    command: string,
    timeoutMs: number,
): Promise<{ exit_code: number; stdout: string; stderr: string }> {
    const args = await msys2BuildCommandArgs(executablePath, command);
    if (!args) {
        const result = await execa(executablePath, ["-lc", command], {
            reject: false,
            windowsHide: true,
            timeout: timeoutMs,
        });
        return {
            exit_code: typeof result.exitCode === "number" ? result.exitCode : -1,
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
        };
    }
    const result = await execa(executablePath, args, {
        reject: false,
        windowsHide: true,
        timeout: timeoutMs,
    });
    return {
        exit_code: typeof result.exitCode === "number" ? result.exitCode : -1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
    };
}
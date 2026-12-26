// packages/main/src/libs/toolspec/programmatic/bash.runtime.ts
//
// Bash（MSYS2）运行时 hook 与命令行适配。
//
// 保留原因：
//   - MSYS2 的 shell 参数（-defterm -no-start -here ...）无法用通用 argv 模板表达；
//   - pacman 镜像写入是副作用（写文件 + 执行 pacman），JSON 只负责触发；
//   - `detectPackageManager` 依赖平台探测（PATH + 常见目录），保留在代码里。
//
// 【MSYS2 的 PATH 清洗坑 —— 本次修复的核心】
//
//   用户实测（Windows）：`run_bash` 敲 `npm --version` → `command not found`，
//   即使 nodejs + python 已启用并就绪，且 manager 的 PATH 注入在 Linux
//   下**已生效**（见 `which npm` 返回 `<userData>/runtime/code/nodejs/bin/npm`）。
//
//   根因不是大小写（虽然那个也修了）—— **是 MSYS2 的 `/etc/profile`**：
//
//   - `msys2_shell.cmd` 内会再起一层 `/usr/bin/bash`；
//   - 该 bash 的 `/etc/profile` 里那句 `PATH=/mingw64/bin:...` 会把外部
//     注入到 `env.PATH` 的「非白名单」目录**洗掉**（只保留 `/c/Windows` 等
//     硬编码路径；`AppData\Roaming\unigen\runtime\code\...` 之类自定义
//     app 路径不在白名单里 → 被清空）；
//   - 结果：execa 的 `env.PATH` 铺垫的 manager dirs**根本到不了** bash 的
//     内部 shell 里。
//
//   修法：**让 MSYS2 shell 自己 export** —— 在真正执行 command 的 bash 内
//   一层做 `export PATH="<msys 风格目录>:$PATH"` 前缀（在 `/etc/profile`
//   之后跑，不会被清洗）。**装在 `bashMsys2Rewrite` hook 里**，由
//   `builtin-hooks.ts` 装配。
//
//   msys 风格目录从 `getReadyBinDirs()`（`appLife.coderuntime`）拿：
//   - 那是 Windows 绝对路径（`C:\Users\…\nodejs\bin`）；
//   - 需转成 bash 可识别的 POSIX 路径（`/c/Users/…/nodejs/bin`）；
//   - 转法 `toMsysPath`：盘符 `C:\` → `/c/`；反斜杠 → 正斜杠；其他
//     原样（相对 / UNC 之类少见、避免复杂，走「不转」保守降级）。
//
//   为什么 hook 而不是「往 MSYS2 里写 /etc/profile.d/unigen-path.sh」：
//     - sh 文件是静态的 → 启停工具后要重写 → 每次 `enable / disable` 都得
//       联动，改面大；
//     - hook 里的 `export PATH` 是**动态**（每次 run_bash 现查现拼），
//       list 从 `getReadyBinDirs()` 的 TTL 缓存拿 → 副作用为 0，启用 /
//       停用后 5 秒内自动生效；
//     - `addToolspec` 引入新工具 → `getReadyBinDirs()` 立即可见。

import { stableConfig } from "$libs/store/stable.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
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

// ── Windows → MSYS2 POSIX 路径转换 ──────────────────────────────
//
// `C:\Users\foo\bar` → `/c/Users/foo/bar`
//
// 规则（**保守**：只转「盘符 + 绝对路径」这一确定可转的形式）：
//   - `^[A-Za-z]:[\\/].*` → `/c/...`（盘符转小写，`\` 转 `/`）；
//   - 其它（相对路径 / UNC `\\server\share` / `/…` 已是 posix）→ 原样返回。
//
// UNC 转 `/…` 是一个**真**存在但极罕见的场景（用户把应用数据目录放
// 网络盘）；这里**不**处理 —— 当作「转不了」保守返回原样。若未来遇到，
// 再补 `//server/share` 规则。
//
// 这个函数是纯函数、可单测。**注意**：MSYS2 的 `/etc/profile` 也许用
// `cygpath -u` 转换了原 PATH 的一部分；我们「尽量按 msys2 预期」拼 —— 但
// **不**依赖它的结果，因为我们要绕开 /etc/profile 的清洗（洗后的 PATH
// 未必含我们的目录）。
function toMsysPath(winPath: string): string {
    const trimmed = winPath.trim();
    if (!trimmed) return "";
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(trimmed);
    if (!m) return trimmed; // 判不出 / 相对 / 已是 posix / UNC —— 保守原样
    const drive = m[1]!.toLowerCase();
    const rest = m[2]!.replace(/\\/g, "/");
    return `/c`.replace("c", drive) + "/" + rest;
}

/** MSYS2 用的 shell-escape 单引号字面量。空串返回 `''`。 */
function shQuote(value: string): string {
    if (value === "") return "''";
    // 用单引号包：内部单引号替换为 `'\''`（POSIX 通用写法）
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 生成「export PATH」前缀命令（用于 MSYS2 shell 的 `-c` 内层）。
 *
 * 输入是**当前已就绪工具的 bin 目录清单**（Windows 路径）；
 * 输出是要 prepend 到 command 前面的 `export PATH=...;` 语句。
 *
 * 返回：
 *   - `undefined` —— 没目录（模块没启动 / 无就绪工具）→ 调用方**不**要
 *     加前缀（保存「历史行为」原样）；
 *   - 字符串 —— `export PATH='<d1>:<d2>:${PATH}'` —— **注意保留 `${PATH}`**
 *     的**原**值（通过给 export 用**双引号**内部拼 —— 而不是把原 PATH 照
 *     抄进来）。
 *
 * 为什么用 `${PATH}` 而不是把当前 PATH 直接写死：
 *   - bash 的 `export` 语句在**运行时**（`/etc/profile` 之后）才执行 →
 *     此时 `${PATH}` 已是 /etc/profile 洗过的值；我们在它**前**面 prepend
 *     → 保留系统 + /etc/profile 的所有项，仅在前加我们的；
 *   - `export PATH='<ours>':"$PATH"` —— **双引号**包 `$PATH` 变量展开、
 *     **单引号**死值（防目录里 `:`、引号之类的怪字符）。
 */
function buildMsysPathExportPrefix(winDirs: readonly string[]): string | undefined {
    if (winDirs.length === 0) return undefined;

    // Windows 转 msys 风格。转不了的（相对 / UNC）—— 保守跳过（**不**要
    // 把路径原样塞进 POSIX PATH 里，对 MSYS2 只是垃圾字符串）。
    const msysDirs: string[] = [];
    for (const d of winDirs) {
        const msys = toMsysPath(d);
        if (!msys) continue;
        msysDirs.push(msys);
    }
    if (msysDirs.length === 0) return undefined;

    // 用 `:` 拼一次，再用 shQuote 包住整个死值（避免单独每个目录都 `''` 一遍
    // 造成串冗长）。
    const dead = msysDirs.join(":");
    // `export PATH='<dead>':"$PATH"` —— 双引号包变量展开、单引号包死值。
    const export_stmt = `export PATH=${shQuote(dead)}:"$PATH"`;
    // 分号后是分号。**保留原 command**，仅**前置**。
    return `${export_stmt}; `;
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

// ── MSYS2 run_bash 专用：PATH export 前缀（本次新增） ───────────

/**
 * 从 `appLife.coderuntime.getReadyBinDirs()` 拿到靠状目录并生成
 * **MSYS2 侧**的 `export PATH=...;` 前缀（供 `run_bash` 的 MSYS2 分支
 * 前置到 command 前 —— **绕开 /etc/profile 的 PATH 清洗**）。
 *
 * 返回：
 *   - `undefined` —— 没工具就绪 / <coderuntime> 未注入 / 目录转不成 msys 样式
 *     → 调用方**不**加前缀（与历史行为一致，零风险）；
 *   - 字符串 —— 要前置到 `command` 前面的完整语句（末尾**含** `; `）。
 *
 * 为什么把这块放这里的 `bash.runtime.ts` 而非 `shared.ts`：
 *   - 这是 **MSYS2 专属**的清理 / 转换 / 引号规则（`/c/...`、`export PATH`）——
 *     非 MSYS2 环境的 PATH 注入主要靠 `runCommand` 层 execa `env`
 *     （已在 `exec.ts` 中）；MSYS2 因为 /etc/profile 洗 PATH，必须用
 *     「自身 export」的**另一**条路。
 *
 * 为什么是「hook 抓 getReadyBinDirs」而**不是**在 `bashMsys2Rewrite`
 * 传参：该 hook 是「argv → 改 argv」的一次性**纯**转换（不含 IO / 状态），
 * 保持其**纯函数语义**；而本函数是**有 IO 的**（读 manager 缓存）——
 * 分开，调用方（`builtin-hooks.ts` 的 `bashMsys2Rewrite`）内联调用即可。
 *
 * **⚠️ 一个**必读**的细节**：`bashMsys2Rewrite` 拼出的 `msys2BuildCommandArgs`
 * 里是 `-c <cmd>` —— cmd 里的 `export PATH=...; <原 cmd>`。
 *
 * 若 `msys2BuildCommandArgs` **换**成「用 `-c` 后跟两个 argv」那种写法 ——
 * 那 `;` 后那句两个 `-c` 不串联 —— 不会，MSYS2 的 `-c <cmd>` 只收一个
 * 参数（单 string），我们拼一气读没毛病。
 */
export async function buildMsys2PathExportForRunBash(): Promise<
    string | undefined
> {
    if (process.platform !== "win32") return undefined;

    // 动态 import：避免 `bash.runtime.ts` 模块级引 tapable 容器（保持
    // 本文件其余部分（如 `detectPackageManager` / postExtract）走纯逻辑、
    // 便于单测 / 早阶导入）。**只在真调 run_bash 时**才挖这个依赖。
    let runtime: { getReadyBinDirs?: () => Promise<string[]> } | undefined;
    try {
        const { appLife } = await import("$libs/utils/tapable/applife.js");
        runtime = (
            appLife as unknown as {
                coderuntime?: {
                    getReadyBinDirs?: () => Promise<string[]>;
                };
            }
        ).coderuntime;
    } catch {
        return undefined;
    }

    if (!runtime?.getReadyBinDirs) return undefined;

    let dirs: string[];
    try {
        dirs = await runtime.getReadyBinDirs();
    } catch (error) {
        Logger.warn(
            `[toolspec:msys2] 获取已就绪工具 bin 目录失败（跳过 PATH export 前缀）：` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        return undefined;
    }

    return buildMsysPathExportPrefix(dirs);
}

// 导出给单测
export const __testing = {
    toMsysPath,
    shQuote,
    buildMsysPathExportPrefix,
};
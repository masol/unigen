// packages/main/src/libs/mcp/prerequisite.ts
//
// 前置进程（prerequisite process）的单进程生命周期封装。
//
// 从 `client.ts` 抽离：本文件只关心「进程如何 spawn / 如何终止 /
// 如何诊断失败」，不关心 MCP 连接、不关心进程池化、不关心广播。
//
// 设计要点（与原来 `client.ts` 中的实现完全一致，仅迁移）：
//   - 语义：sse/http transport 可选声明 `prerequisiteCommand`；
//     该进程必须在建立 MCP 连接之前启动并保持存活；
//     连接成功前进程退出视为失败。
//   - 生命周期：由调用方（ClientPool 或 `client.ts` 的向后兼容直连路径）
//     负责 `terminate()`；本文件不持有全局状态。
//   - 进程组语义（Unix）：`detached: true` 创建独立进程组，
//     `process.kill(-pid)` 整树清理；Windows 用 `taskkill /T /F`。
//   - 可观测性：保留 stderr/stdout 末尾 32 行；连接失败时拼进错误信息；
//     对 PATH / 权限 / ENOENT 常见坑做启发式诊断。
//
// 【本次改动】
//   `launchPrerequisite` 新增可选 `extraEnv` 参数（第三个位置来自
//   `cfg.transport.env`）—— 支持把用户声明的自定义环境变量传入前置
//   进程；`buildPrerequisiteEnv` 合并语义为"覆盖"（用户声明的变量
//   覆盖父进程 / 最小透传清单中的同名变量），不改变原有行为。
//
// 不做的三件事（避免越界）：
//   1. 不重试、不判断"就绪"——那是连接层的职责（`connectMcpServer`）；
//   2. 不广播、不 toast——那是 `notify.ts` 的职责；
//   3. 不决定"何时 start / stop"——那是 `PrerequisitePool` 的职责。

import Logger from "electron-log/main.js";
import { spawn } from "node:child_process";

// ─────────────────────────────────────────────────────────────
// 常量（与原先 `client.ts` 保持一致）
// ─────────────────────────────────────────────────────────────

/** 启动后等待进程就绪的初始延迟。 */
export const PREREQ_INITIAL_DELAY_MS = 1000;
/** 从启动到连接成功的最长总时长（含初始延迟）。 */
export const PREREQ_TOTAL_TIMEOUT_MS = 15000;
/** 单次连接尝试的超时（防止某一次尝试无限挂起）。 */
export const PREREQ_ATTEMPT_TIMEOUT_MS = 2000;
/** 两次尝试之间的等待间隔。 */
export const PREREQ_RETRY_INTERVAL_MS = 500;
/** SIGTERM 后等待退出、再发 SIGKILL 的宽限期。 */
export const PREREQ_TERMINATE_GRACE_MS = 3000;
/** 诊断用环形缓冲：最多保留多少行。 */
export const PREREQ_TAIL_MAX_LINES = 32;
/** 诊断用环形缓冲：单行最多多少字符（超出截断）。 */
export const PREREQ_TAIL_MAX_LINE_LEN = 1024;

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

/**
 * 单个前置进程的可观测句柄。
 *
 * - `exited` 一旦为 true 不会回滚；
 * - `exitPromise` 在进程「第一次退出」时 resolve；
 *   连接层的重试循环与 `PrerequisitePool` 的清理都依赖它；
 * - `stderrTail` / `stdoutTail` 为末尾环形缓冲，用于错误信息拼接。
 */
export interface PrerequisiteProcess {
    readonly command: string;
    readonly pid: number;
    readonly exited: boolean;
    readonly exitCode: number | null;
    readonly exitSignal: NodeJS.Signals | null;
    readonly exitError: Error | null;
    readonly stderrTail: string;
    readonly stdoutTail: string;
    readonly exitPromise: Promise<void>;
    terminate(): Promise<void>;
}

// ─────────────────────────────────────────────────────────────
// 小工具
// ─────────────────────────────────────────────────────────────

export function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeTailBuffer(
    maxLines: number,
    maxLineLen = PREREQ_TAIL_MAX_LINE_LEN,
) {
    const lines: string[] = [];
    let partial = "";
    const truncate = (line: string): string =>
        line.length > maxLineLen ? line.slice(0, maxLineLen) + "…" : line;

    return {
        push(chunk: string): void {
            partial += chunk;
            let idx: number;
            while ((idx = partial.indexOf("\n")) >= 0) {
                const line = partial.slice(0, idx);
                partial = partial.slice(idx + 1);
                lines.push(truncate(line));
                if (lines.length > maxLines) lines.shift();
            }
            const cap = maxLineLen * 4;
            if (partial.length > cap) partial = partial.slice(-cap);
        },
        text(): string {
            const out = [...lines];
            if (partial) out.push(truncate(partial));
            return out.join("\n");
        },
    };
}

/**
 * 构建受控的子进程环境变量。
 *
 * 背景：spawn 的 env 默认等于 process.env，会把父进程（Electron 主进程）
 * 中的任意变量（例如 MODE=development）一并传给子进程，导致命令行为异常。
 * 这里只透传运行命令所需的最小集合。
 *
 * 注意：PATH 必须保留 —— Node 文档明确说明，若设置了 env 但不包含 PATH，
 * Unix 下会回退到极简默认路径（/usr/bin:/bin），大概率导致 node / npx
 * 找不到。
 *
 * ── 本次改动：合并 `extraEnv` ───────────────────────────────
 *
 * 来自 `cfg.transport.env`（http / sse 传输的 env 字段）。合并语义为
 * **覆盖**：
 *   - 顺序在"最小透传清单"之后，因此用户声明的同名变量（例如 PATH）
 *     会覆盖默认值；
 *   - 用户未声明的变量（例如 LANG），沿用默认值（最小透传）。
 *
 * 为什么用覆盖而不是前置拼接：前置进程往往和 user 系统上的 PATH 不
 * 完全一致；`packages` 层用前置（典型场景是 npm install 时 node 必须
 * 就位），但前置进程通常**不希望**把某个目录前置到 PATH。因此"覆盖"
 * 语义更贴合直觉 —— 用户如果真想前置，就在 env.PATH 里自己拼出来。
 */
export function buildPrerequisiteEnv(
    extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
    const isWin = process.platform === "win32";

    const env: NodeJS.ProcessEnv = {
        // 必须：定位 node / npx / npm 等可执行文件
        PATH: process.env.PATH,

        // npx / npm 缓存目录依赖 HOME（Windows 为 USERPROFILE）
        ...(isWin
            ? { USERPROFILE: process.env.USERPROFILE }
            : { HOME: process.env.HOME }),

        // 临时目录（三者按平台存在其一或全部）
        TMPDIR: process.env.TMPDIR,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
    };

    if (!isWin) {
        // 保证子进程输出编码与日志采集一致，并保留用户预期的 shell
        env.LANG = process.env.LANG;
        env.LC_ALL = process.env.LC_ALL;
        env.SHELL = process.env.SHELL;
    }

    // 用户声明覆盖默认值（例如自定义 PATH / API_KEY / PORT）。
    if (extraEnv) {
        for (const [key, value] of Object.entries(extraEnv)) {
            if (value === undefined) continue;
            env[key] = value;
        }
    }

    // 清理 undefined（覆盖上面合并进来的可选字段）。
    for (const key of Object.keys(env)) {
        if (env[key] === undefined) delete env[key];
    }

    return env;
}

/**
 * 启动前置应用进程。
 *
 * 关键点：
 *   - `detached: !isWin`：Unix 下创建独立进程组，让 `bash -lc 'npx ...'`
 *     整棵子进程树都可以用 `process.kill(-pid)` 一次性清理。
 *     Windows 不 detached（会弹控制台），用 taskkill /T /F 杀树。
 *   - `stdio: ["ignore", "pipe", "pipe"]`：stdin 关闭防止交互卡死；
 *     stdout/stderr 必须消费，否则 64KB 管道满会阻塞子进程。
 *   - `shell: true`：保留 shell 解析（用户可写 `cd x && npm start`）。
 *   - `env: buildPrerequisiteEnv(extraEnv)`：不继承父进程全部环境变量；
 *     用户声明的自定义 env（`cfg.transport.env`）以**覆盖**语义并入。
 */
export function launchPrerequisite(
    command: string,
    extraEnv?: Readonly<Record<string, string>>,
): PrerequisiteProcess {
    const isWin = process.platform === "win32";
    const stderrTail = makeTailBuffer(PREREQ_TAIL_MAX_LINES);
    const stdoutTail = makeTailBuffer(PREREQ_TAIL_MAX_LINES);

    const proc = spawn(command, {
        shell: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWin,
        env: buildPrerequisiteEnv(extraEnv),
    });

    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => stdoutTail.push(chunk));
    proc.stderr?.on("data", (chunk: string) => stderrTail.push(chunk));

    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let exitError: Error | null = null;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
    });

    proc.on("exit", (code, signal) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        resolveExit();
    });
    proc.on("error", (err) => {
        exited = true;
        exitError = err;
        resolveExit();
    });

    void exitPromise.then(() => {
        Logger.debug(
            `[MCP] 前置应用已退出` +
            `（code=${exitCode ?? "?"}, signal=${exitSignal ?? "-"}）：${command}`,
        );
    });

    /** 向整棵子进程树发送信号；Unix 用 -pid 打进程组，回退到单进程。 */
    const trySignal = (sig: NodeJS.Signals): void => {
        if (isWin) return;
        try {
            process.kill(-proc.pid!, sig);
            return;
        } catch {
            // 进程组不存在 / 已经退出 → 回退到单进程 kill
        }
        try {
            proc.kill(sig);
        } catch {
            // ignore
        }
    };

    return {
        command,
        get pid() {
            return proc.pid ?? -1;
        },
        get exited() {
            return exited;
        },
        get exitCode() {
            return exitCode;
        },
        get exitSignal() {
            return exitSignal;
        },
        get exitError() {
            return exitError;
        },
        get stderrTail() {
            return stderrTail.text();
        },
        get stdoutTail() {
            return stdoutTail.text();
        },
        exitPromise,
        async terminate() {
            if (exited || !proc.pid) return;
            const pid = proc.pid;

            if (isWin) {
                await new Promise<void>((resolve) => {
                    const killer = spawn(
                        "taskkill",
                        ["/pid", String(pid), "/T", "/F"],
                        { windowsHide: true, stdio: "ignore" },
                    );
                    killer.once("exit", () => resolve());
                    killer.once("error", () => resolve());
                });
                return;
            }

            trySignal("SIGTERM");
            const timedOut = await Promise.race([
                exitPromise.then(() => false),
                sleepMs(PREREQ_TERMINATE_GRACE_MS).then(() => true),
            ]);
            if (timedOut && !exited) trySignal("SIGKILL");
        },
    };
}

// ─────────────────────────────────────────────────────────────
// 诊断（供连接层在失败时组装错误信息）
// ─────────────────────────────────────────────────────────────

export function buildPrerequisiteDiagnosis(
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null,
    stderrTail: string,
): string {
    if (exitSignal && exitSignal !== "SIGTERM" && exitSignal !== "SIGINT") {
        return `进程被信号终止（${exitSignal}）；可能是内存不足（OOM）、权限或程序崩溃。`;
    }
    if (
        /env:\s+[^\n]*No such file or directory/i.test(stderrTail) ||
        /(?:node|npx|npm|yarn|pnpm|pnpx)[^\n]*(?:command )?not found/i.test(
            stderrTail,
        )
    ) {
        return (
            "疑似 PATH 问题：命令内部依赖 PATH 中的 node / npx / npm 等，" +
            "而 Electron 从桌面启动时的 PATH 通常不含 nvm / asdf / volta 目录。" +
            "可改用登录 shell 包裹命令（例如 `bash -lc '<你的命令>'`）。"
        );
    }
    if (/permission denied|EACCES/i.test(stderrTail)) {
        return "疑似权限问题：请检查该命令对应文件是否可执行（chmod +x）。";
    }
    if (/ENOENT/i.test(stderrTail)) {
        return "命令或依赖文件不存在：请检查 prerequisiteCommand 的路径与拼写。";
    }
    if (exitCode !== null && exitCode !== 0) {
        return `进程以非零退出码结束（exitCode=${exitCode}）。`;
    }
    return "";
}

/**
 * 把"前置进程已退出"组装成带诊断与末尾 stderr/stdout 的错误对象。
 *
 * 连接层（`client.ts`）的连接重试循环与池层（`PrerequisitePool`）在
 * 观测到进程已退出时都会复用这个函数，保证错误信息一致、可排障。
 */
export function prerequisiteExitedError(
    prereq: PrerequisiteProcess,
): Error {
    const stderrTrim = prereq.stderrTail.trim();
    const stdoutTrim = prereq.stdoutTail.trim();
    const tail = stderrTrim || stdoutTrim;

    const detail = prereq.exitError
        ? prereq.exitError.message
        : prereq.exitSignal
            ? `进程被信号终止（${prereq.exitSignal}）`
            : prereq.exitCode !== null
                ? `进程以退出码 ${prereq.exitCode} 结束`
                : "进程已退出（原因未知）";

    const diagnosis = buildPrerequisiteDiagnosis(
        prereq.exitCode,
        prereq.exitSignal,
        stderrTrim,
    );

    const parts: string[] = [`[MCP] 前置应用进程已退出：${detail}`];
    if (diagnosis) parts.push(`诊断：${diagnosis}`);
    if (tail) parts.push(`--- stderr/stdout 末尾 ---\n${tail}`);

    return new Error(parts.join("\n"));
}
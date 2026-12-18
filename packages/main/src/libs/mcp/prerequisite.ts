// packages/main/src/libs/mcp/prerequisite.ts
//
// 前置进程（prerequisite process）的单进程生命周期封装。
//
// ── 本轮改动 ────────────────────────────────────────────────
//
//   1. ✨ `launchPrerequisite(command, extraEnv?, cwd?)` —— 新增第三
//      参数 `cwd`，透传给 `spawn`，使前置进程在指定的工作目录中运行。
//      调用方（`PrerequisitePool`）根据 `projectScoped` + 解析到的当前
//      项目 cwd 决定是否传入；不传时保持原有行为（父进程 cwd）。
//   2. 其它逻辑（进程组语义、stderr/stdout 环形缓冲、诊断等）保持不变。

import Logger from "electron-log/main.js";
import { spawn } from "node:child_process";

// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────

export const PREREQ_INITIAL_DELAY_MS = 1000;
export const PREREQ_TOTAL_TIMEOUT_MS = 15000;
export const PREREQ_ATTEMPT_TIMEOUT_MS = 2000;
export const PREREQ_RETRY_INTERVAL_MS = 500;
export const PREREQ_TERMINATE_GRACE_MS = 3000;
export const PREREQ_TAIL_MAX_LINES = 32;
export const PREREQ_TAIL_MAX_LINE_LEN = 1024;

// ─────────────────────────────────────────────────────────────
// 类型
// ─────────────────────────────────────────────────────────────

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
 * 来自 `cfg.transport.env`（http / sse 传输的 env 字段）。合并语义为**覆盖**。
 */
export function buildPrerequisiteEnv(
    extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
    const isWin = process.platform === "win32";

    const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        ...(isWin
            ? { USERPROFILE: process.env.USERPROFILE }
            : { HOME: process.env.HOME }),
        TMPDIR: process.env.TMPDIR,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
    };

    if (!isWin) {
        env.LANG = process.env.LANG;
        env.LC_ALL = process.env.LC_ALL;
        env.SHELL = process.env.SHELL;
    }

    if (extraEnv) {
        for (const [key, value] of Object.entries(extraEnv)) {
            if (value === undefined) continue;
            env[key] = value;
        }
    }

    for (const key of Object.keys(env)) {
        if (env[key] === undefined) delete env[key];
    }

    return env;
}

/**
 * 启动前置应用进程。
 *
 * ✨ 本轮新增第三参 `cwd`：若传入，则作为 `spawn` 的 `cwd` 选项；
 * 未传时沿用父进程工作目录（旧行为，完全向后兼容）。
 *
 * 注意：`spawn` 的 `cwd` 是**执行时的工作目录**（chdir 后 spawn），
 * 与 `command` 字符串是否包含绝对路径无关。项目路径可能被用于
 * 让前置进程读写"当前项目"的数据文件。
 */
export function launchPrerequisite(
    command: string,
    extraEnv?: Readonly<Record<string, string>>,
    cwd?: string,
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
        ...(cwd ? { cwd } : {}),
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
            `（code=${exitCode ?? "?"}, signal=${exitSignal ?? "-"}, cwd=${cwd ?? "(default)"}）：${command}`,
        );
    });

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
// 诊断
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
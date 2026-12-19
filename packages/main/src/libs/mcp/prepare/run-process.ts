// packages/main/src/libs/mcp/prepare/run-process.ts
//
// 以“主进程同等环境 / cwd 策略”启动一个前置操作子进程，并提供：
//   - 流式输出回调；
//   - 检测“已输出二维码”；
//   - 等待正常退出（带超时）；
//   - 取消/失败时强制杀进程（含进程组）。
//
// ── 本轮修正 ──────────────────────────────────────────────
//
//   **env 策略**由 `buildPrerequisiteEnv(opts.env)` 改为：
//     - `opts.env` 显式给出（非空）→ 用它作为**覆盖**（merge 到 process.env）；
//     - `opts.env` 为空 / 未给 → **直接使用 process.env**。
//
//   理由：`buildPrerequisiteEnv` 只透传最小集合（PATH / HOME / TMPDIR /
//   LANG / LC_ALL / SHELL 等），不含 `NODE_*` / `NVM_*` / 自定义 `*_PATH`。
//   `weixin-login` 是 node/python 脚本，其 shebang 依赖 `#!/usr/bin/env node`
//   （需要 PATH 里的 node，且可能依赖 `NODE_OPTIONS` / 镜像 `npm_config_*`
//   等）；最小集常导致 110ms 内退出、没有任何 stdout。
//
//   语义方向：**"与主进程一致"优先**——不透明丢环境变量是最常见的事故来源。

import Logger from "electron-log/main.js";
import { spawn, type ChildProcess } from "node:child_process";

export interface RunProcessOptions {
    command: string;
    /** 通过 shell 执行（与前置进程一致，支持 `npx xxx` 这类命令串）。 */
    shell?: boolean;
    /**
     * 显式覆盖的环境变量。**非空**时用于**merge 到 `process.env` 之上**
     * （同名键以本对象为准）；未给 / 空对象时**直接使用 `process.env`**。
     *
     * 注意：与本文件的历史语义相反——历史上调用方传 `undefined` 时
     * 走的是"前置进程池最小集"，那是 PrerequisitePool 的语义，不适用于
     * "跑一次性的登录脚本"。
     */
    env?: Readonly<Record<string, string>>;
    cwd?: string;
    /** 原始输出（含 ANSI）回调。 */
    onOutput?: (chunk: string) => void;
    /** 累计纯文本输出（供解析二维码）。会在每个 chunk 后调用。 */
    onAccumulated?: (plainText: string) => void;
    /** 进程退出回调（无论自然退出 / 被终止 / 错误）。 */
    onExit?: (info: {
        code: number | null;
        signal: NodeJS.Signals | null;
        tail: string;
    }) => void;
}

export interface RunningProcess {
    pid: number;
    /** 进程自然结束（resolve）或被终止（也 resolve，以 exited 标记）。 */
    exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    /** 强制终止（进程组 / taskkill），幂等。 */
    kill(): Promise<void>;
}

const KILL_GRACE_MS = 3000;
const TAIL_MAX_CHARS = 2000;

/**
 * 计算本进程 spawn 时使用的 env。
 *
 * 语义：
 *   - `opts.env` 存在且非空 → **merge `process.env` + `opts.env`**
 *     （沿用 predecessor 的 override 语义）；
 *   - `opts.env` 为空 / 未给 → **直接 process.env**。
 *
 * 与旧实现差异：
 *   - 旧版：为 `undefined` 时走 `buildPrerequisiteEnv()` 最小集；
 *   - 新版：为 `undefined` 时直接 process.env（"与主进程一致"）。
 *   - 保留 `buildPrerequisiteEnv` 的 import 是为了不侵入地兼容：若调用方
 *     想复用"最小集"语义，可显式传一个空对象 `{}` 并附加开关——不过本
 *     仓库内目前**只在本策略里调用 `runProcess`**，不需要该开关。
 */
function resolveSpawnEnv(
    extra: Readonly<Record<string, string>> | undefined,
): NodeJS.ProcessEnv {
    if (extra && Object.keys(extra).length > 0) {
        return {
            ...(process.env as Record<string, string>),
            ...extra,
        };
    }
    return { ...process.env } as NodeJS.ProcessEnv;
}

/**
 * 启动一次性命令。
 *
 * 注意：stdout/stderr 合并为同一流（二维码可能输出到 stderr），
 * 因此统一监听并拼接。
 */
export function runProcess(opts: RunProcessOptions): RunningProcess {
    const isWin = process.platform === "win32";
    const useShell = opts.shell ?? true;

    Logger.debug(
        `[MCP-Prepare] runProcess: shell=${useShell} cwd=${opts.cwd ?? "(default)"} ` +
        `cmd=${opts.command}`,
    );

    const child: ChildProcess = spawn(opts.command, {
        shell: useShell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWin,
        env: resolveSpawnEnv(opts.env),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });

    let accumulated = "";
    let exited = false;
    const tail = (): string => accumulated.slice(-TAIL_MAX_CHARS);

    const handleChunk = (stream: "stdout" | "stderr") =>
        (buf: Buffer | string): void => {
            const chunk = typeof buf === "string" ? buf : buf.toString("utf8");
            accumulated += chunk;
            try {
                opts.onOutput?.(chunk);
            } catch (e) {
                Logger.warn(`[MCP-Prepare] onOutput 回调异常:`, e);
            }
            try {
                opts.onAccumulated?.(accumulated);
            } catch (e) {
                Logger.warn(`[MCP-Prepare] onAccumulated 回调异常:`, e);
            }
            Logger.debug(
                `[MCP-Prepare] ${stream} chunk (${chunk.length}B): ` +
                `${chunk.length > 200 ? chunk.slice(0, 200) + "…" : chunk}`,
            );
        };

    child.stdout?.on("data", handleChunk("stdout"));
    child.stderr?.on("data", handleChunk("stderr"));

    let resolveExited:
        | ((v: { code: number | null; signal: NodeJS.Signals | null }) => void)
        | undefined;
    const exitedPromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
    }>((resolve) => {
        resolveExited = resolve;
    });

    const finalize = (
        code: number | null,
        signal: NodeJS.Signals | null,
        reason: "exit" | "error",
    ): void => {
        if (exited) return;
        exited = true;
        Logger.debug(
            `[MCP-Prepare] 进程结束（${reason}）code=${code ?? "?"} ` +
            `signal=${signal ?? "-"}，输出尾部:\n${tail() || "(空)"}`,
        );
        try {
            opts.onExit?.({ code, signal, tail: tail() });
        } catch (e) {
            Logger.warn(`[MCP-Prepare] onExit 回调异常:`, e);
        }
        resolveExited?.({ code, signal });
    };

    child.on("exit", (code, signal) => finalize(code, signal, "exit"));
    child.on("error", (err) => {
        Logger.warn(`[MCP-Prepare] 子进程错误:`, err);
        finalize(null, null, "error");
    });

    const trySignalGroup = (sig: NodeJS.Signals): void => {
        if (isWin) return;
        try {
            if (child.pid) process.kill(-child.pid, sig);
            return;
        } catch {
            // 进程组不存在 → 回退单进程
        }
        try {
            child.kill(sig);
        } catch {
            // ignore
        }
    };

    async function kill(): Promise<void> {
        if (exited || !child.pid) return;

        if (isWin) {
            await new Promise<void>((resolve) => {
                const killer = spawn(
                    "taskkill",
                    ["/pid", String(child.pid), "/T", "/F"],
                    { windowsHide: true, stdio: "ignore" },
                );
                killer.once("exit", () => resolve());
                killer.once("error", () => resolve());
            });
            return;
        }

        trySignalGroup("SIGTERM");
        const timedOut = await Promise.race([
            exitedPromise.then(() => false),
            new Promise<boolean>((r) => setTimeout(() => r(true), KILL_GRACE_MS)),
        ]);
        if (timedOut && !exited) trySignalGroup("SIGKILL");
    }

    return {
        get pid() {
            return child.pid ?? -1;
        },
        exited: exitedPromise,
        kill,
    };
}
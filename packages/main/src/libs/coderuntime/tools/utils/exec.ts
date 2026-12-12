// packages/main/src/libs/coderuntime/tools/utils/exec.ts
//
// 通用命令执行封装：把 execa 的通用形态（超时、取消、输出截断、
// 展示命令）收口到一个函数，避免每个 tool 都写一遍。
//
// 与 `coderuntime/tools/shared.ts` 的关系：
//   - shared.ts 的 `limitOutput / formatCommand` 是**纯函数**，继续用；
//   - 本文件新增 `runCommand`，把 execa 调用 + 后续形态聚合成一个函数。
//   - 保留 shared.ts 不动：它自己也有独立用途（路径解析），拆分职责。
//
// 【stdout / stderr 的类型收敛】
//   execa 的 `Result.stdout` 类型是
//     `string | string[] | unknown[] | undefined`
//   —— 受 Options 的 `lines` / `encoding` / transform 影响；当 `stdout`
//   被设为 inherit/ignore/Writable 时为 undefined，当 `lines: true` 或
//   `stdout` 是 object-mode transform 时为数组。
//   本函数当前**只**使用默认 pipe + text 模式（必然 string），但为了：
//     a) 与类型系统对齐（避免 2345）；
//     b) 未来切换到 `lines: true` 等模式时零改动；
//   统一用 `toText()` 收敛为 string。

import { execa, type Options as ExecaOptions } from "execa";
import { formatCommand, limitOutput } from "../shared.js";

export interface RunCommandOptions {
    executable: string;
    args: readonly string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number | undefined;
    stdin?: "ignore" | "inherit";
}

export interface RunCommandResult {
    exit_code: number;
    stdout: string;
    stderr: string;
    duration_ms: number;
    command: string;
    timed_out: boolean;
}

/**
 * 把 execa 的 stdout/stderr 收敛为 string。
 *
 * 语义：
 *   - `string`        → 原样返回；
 *   - `null / undefined` → 空串（inherit/ignore 或 buffer:false）；
 *   - 数组             → 按行 join（保持内容、可读性最强）；
 *   - 其它（Buffer 等） → `String(v)`。
 *
 * 注意：这里**不**抛出"意外类型"错误 —— 命令执行失败本身由
 * `exit_code / timed_out` 表达；输出类型差异不应把工具调用打挂。
 */
function toText(value: unknown): string {
    if (typeof value === "string") return value;
    if (value === null || value === undefined) return "";
    if (Array.isArray(value)) {
        return value
            .map((v) => (typeof v === "string" ? v : String(v)))
            .join("\n");
    }
    return String(value);
}

/**
 * 执行命令并返回统一形态。
 *
 * 语义要点：
 *   - `success !== exit_code === 0`：本函数返回的 `exit_code` 是**命令**的
 *     退出码；「工具基础设施是否成功」（例如 venv 创建失败）在 tool 层
 *     另行判定，不在本处混淆。
 *   - `stdin: "ignore"`：避免交互式命令（ffmpeg "output already exists,
 *     overwrite? [y/N]" 之类）在 GUI 主进程里永久挂起。默认 ignore；
 *     显式传 "inherit" 时透传。
 *   - `windowsHide: true`：避免 Windows 下弹黑框。
 *   - 输出截断保留首尾（见 shared.ts#limitOutput）。
 */
export async function runCommand(
    options: RunCommandOptions,
): Promise<RunCommandResult> {
    const { executable, args, cwd, env, timeoutMs, stdin } = options;

    const execaOptions: ExecaOptions = {
        cwd,
        env,
        timeout: timeoutMs,
        reject: false,
        windowsHide: true,
        stdin: stdin ?? "ignore",
    };

    const start = Date.now();
    const result = await execa(executable, [...args], execaOptions);

    return {
        exit_code: typeof result.exitCode === "number" ? result.exitCode : -1,
        stdout: limitOutput(toText(result.stdout)),
        stderr: limitOutput(toText(result.stderr)),
        duration_ms: Date.now() - start,
        command: formatCommand(executable, args),
        timed_out: result.timedOut === true,
    };
}
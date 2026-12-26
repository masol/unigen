// packages/main/src/libs/coderuntime/tools/utils/exec.ts
//
// 通用命令执行封装：把 execa 的通用形态（超时、取消、输出截断、
// 展示命令）收口到一个函数，避免每个 tool 都写一遍。
//
// 与 `coderuntime/tools/shared.ts` 的关系：
//   - shared.ts 的 `limitOutput / formatCommand` 是**纯函数**，继续用；
//   - 本文件新增 `runCommand`，把 execa 调用 + 后续形态聚合成一个函数；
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
//
// 【取消语义（signal）】
//   - `signal`（用户取消信号）与 `timeoutMs`（超时）会被
//     `combineSignals` 合并为一个 `AbortSignal`，作为 execa 的
//     `cancelSignal`；任一触发都会让底层进程被 kill。
//   - **不再**向 execa 传 `timeout` 选项：避免"timeout 与 cancelSignal
//     里的超时信号两套取消机制并存"造成语义 / 行为分歧。
//   - `timed_out` 通过检查 `cancelSignal.reason` 是否为 `TimeoutError`
//     来区分「超时」与「用户取消」——两者都会让 abort 触发，但只有超时
//     该让 `timed_out` 为 true。否则会给用户"执行超时"的误导提示。
//
// 【PATH 注入 —— 与 `tool-factory` 的关系】
//   所有子进程执行（含 proc 层 `run_bash`，它不走 `createToolsFromSpec`）
//   最终都落到 `runCommand`。**在此统一把**「已就绪工具运行时」的 bin
//   目录**前置**到子进程 PATH：
//
//     - 拿清单：`appLife.coderuntime.getReadyBinDirs()`（manager 侧带 5 秒
//       TTL 缓存，每次 execute 调一次不会成为热点）；
//     - 若 `appLife.coderuntime` 尚未注入（启动早期 / 单测）→ 静默跳过；
//     - 注入失败来自 `getReadyBinDirs` 抛错 / 内部异常 → 静默跳过（PATH
//       注入是**增强**，不是正确性依赖）；不在这里补 `Logger.warn` 避免
//       在异常场景下刷屏 —— 排查走 manager 侧日志。
//
//   与 `tool-factory` 的关系：
//     - `tool-factory` 在组装 `env` 时**也**做了同样的注入（覆盖 spec 级
//       `envPrependByPlatform` 之后、以及 `installNodeDependencies` 走
//       的 execa —— 那条**不**经过 runCommand）；
//     - 两处都做 + dedupe 后无重复副作用；不删 `tool-factory` 那份，因为
//       `installNodeDependencies` 需要 env 里**已经**含 manager dirs。
//
//   本层只**追加**（prepend）PATH；不改 `env` 的其它 key；不 mutate
//   调用方传入的 `options.env` 对象（`{ ...env }` 本地 clone）。

import { combineSignals } from "$libs/utils/signal.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { execa, type Options as ExecaOptions } from "execa";
import { formatCommand, limitOutput, prependDirsToPath } from "../shared.js";

export interface RunCommandOptions {
    executable: string;
    args: readonly string[];
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number | undefined;
    stdin?: "ignore" | "inherit";
    /**
     * 用户侧取消信号（例如用户关闭对话、中断本次任务）。
     *
     * - 同时提供 `timeoutMs > 0`：`combineSignals` 合并后作为 cancelSignal；
     * - 无 `timeoutMs`（或 `timeoutMs <= 0`）但提供 signal：直接透传；
     * - 两者都没有：不传 cancelSignal（命令不限时）。
     */
    signal?: AbortSignal;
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
 * 判断 `AbortSignal.reason` 是否是"超时"触发的 abort。
 *
 * `combineSignals` 内部使用 `AbortSignal.timeout` / `AbortSignal.any`：
 *   - 超时时 reason 是 `TimeoutError`（DOMException）；
 *   - 用户主动取消时 reason 由用户提供，通常没有 `name` 属性；
 *   - 两者合并（`AbortSignal.any`）时，reason 是**先触发方**的 reason。
 *
 * 因此这个判定的语义是「由超时触发」还是「由用户取消触发」，而不是
 * 「此刻两个通道都有信号」，符合 `timed_out` 字段的字段名。
 */
function isTimeoutAbortReason(reason: unknown): boolean {
    if (reason === null || reason === undefined) return false;
    if (typeof reason !== "object") return false;
    return (reason as { name?: unknown }).name === "TimeoutError";
}

/**
 * 从 `appLife.coderuntime` 拉「已就绪工具的 bin 目录清单」。
 *
 * 容错（**静默降级**）：
 *   - `appLife.coderuntime` 未注入（启动早期 / 单测 / 未知环境）→ `[]`；
 *   - `getReadyBinDirs` 缺失 / 抛错 → `[]`；
 *   - 不补 `Logger.warn` —— 避免在「已卸载 / 启动早期」这种可预期场景下
 *     每次都刷一条日志。真要排查走 manager 侧的 `getReadyBinDirs` 日志。
 */
async function resolveReadyBinDirs(): Promise<readonly string[]> {
    // `appLife` 是顶层 tapable 容器；`coderuntime` 是启动编排注入的
    // `CodeRuntimeService` 单例。类型上不强依赖 `CodeRuntimeService`
    // （避免这里再引一次 coderuntime/types），用结构化接口保持松耦合。
    const runtime = (
        appLife as unknown as {
            coderuntime?: {
                getReadyBinDirs?: () => Promise<string[]>;
            };
        }
    ).coderuntime;
    if (!runtime?.getReadyBinDirs) return [];
    try {
        return await runtime.getReadyBinDirs();
    } catch {
        return [];
    }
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
 *   - **取消**：用户 signal 与 timeout 通过 `combineSignals` 合并后作为
 *     `cancelSignal` 交给 execa；任一触发都会让底层进程被终止。
 *   - **PATH 注入**：把 manager 已就绪工具的 bin 目录 prepend 到子进程
 *     的 PATH（详见文件头）。不 mutate 调用方传入的 `env`；clone 后改。
 */
export async function runCommand(
    options: RunCommandOptions,
): Promise<RunCommandResult> {
    const { executable, args, cwd, env, timeoutMs, stdin, signal } = options;

    // ── PATH 注入（不 mutate 入参） ──
    //
    // 所有子进程（含 proc 层 run_bash 等未走 createToolsFromSpec 的
    // 工具）都从此处流出；把「已就绪工具的 bin 目录」前置到 PATH，
    // 让 bash / node / python 的子进程可以直接按裸名调用 npm / uv /
    // ffmpeg 等（不需绝对路径）。
    const effectiveEnv: NodeJS.ProcessEnv = { ...(env ?? {}) };
    const readyDirs = await resolveReadyBinDirs();
    if (readyDirs.length > 0) {
        prependDirsToPath(effectiveEnv, readyDirs);
    }

    // ── 统一信号：超时 + 用户取消合并 ──
    //
    // 边界：
    //   - `timeoutMs` 是 `0` / 负数 / NaN / undefined → 视为「不超时」，
    //     与 execa 的 `timeout: 0 → 不超时` 语义保持一致；
    //   - 此时若还有 signal，则直接使用 signal 本身（用户可取消但不超时）；
    //   - 两者都没有：不传 cancelSignal。
    let cancelSignal: AbortSignal | undefined;
    if (
        typeof timeoutMs === "number" &&
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0
    ) {
        cancelSignal = combineSignals(signal, timeoutMs);
    } else if (signal) {
        cancelSignal = signal;
    }

    const execaOptions: ExecaOptions = {
        cwd,
        // execa 默认 `extendEnv: true` → 没在 effectiveEnv 里出现的 key
        // 仍会从 process.env 继承；effectiveEnv.PATH 若已由 readyDirs
        // 前置 → 覆盖继承的 PATH。
        env: effectiveEnv,
        // 不再传 `timeout: timeoutMs`：超时由 cancelSignal 里的超时信号承担，
        // 与用户取消走同一路径，避免"两套取消机制抢着 kill"。
        reject: false,
        windowsHide: true,
        stdin: stdin ?? "ignore",
        ...(cancelSignal ? { cancelSignal } : {}),
    };

    const start = Date.now();
    const result = await execa(executable, [...args], execaOptions);

    const timed_out =
        cancelSignal?.aborted === true &&
        isTimeoutAbortReason(cancelSignal.reason);

    return {
        exit_code: typeof result.exitCode === "number" ? result.exitCode : -1,
        stdout: limitOutput(toText(result.stdout)),
        stderr: limitOutput(toText(result.stderr)),
        duration_ms: Date.now() - start,
        command: formatCommand(executable, args),
        timed_out,
    };
}
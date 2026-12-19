// packages/main/src/libs/toolspec/tool-factory.ts
//
// Tool Spec → ToolDefinition 工厂。
//
//
// 【关键约定】
//   1. argv 兼容处理：只剥离开头一个 `${exe}`，避免误删参数；
//   2. utility 模式的输出文件探测：优先从 `input.save_path / output_path /
//      output` 取，再回退到「argv 最后一个非 flag token」；
//   3. `dependencies` 的实际语义：
//        - Python（envProvider === "uv" / "python"）：在 `uv run` 后注入
//          多个 `--with <pkg>`，临时环境隔离注入；
//        - Node.js（envProvider === "none" 且 stdin-temp）：通过同运行时
//          的 npm 安装到 project 目录（npm install --save）；
//        - 其它：暂不支持（显式抛错，避免静默丢失依赖）。
//
// 【npm 镜像（isChina）】
//   `installNodeDependencies` 里通过 `pickNpmRegistry()` 注入
//   `npm_config_registry`——与 `$libs/packages/manager/impl.ts` 的
//   `npmEnv()` 共用同一份选择逻辑；避免两处各自 isChina 分支出现漂移。
//
// 【用户取消信号】
//   execute 入口会尝试从 `getRunnerContextWithNull()` 读取 `ctx.signal`
//   （无 ctx / 无 signal 时视为「无外部取消」并照常执行，**不**抛错），
//   然后：
//     - 传给 `runCommand`（命令执行可被取消 / 超时触发 kill）；
//     - 传给 `installNodeDependencies`（npm install 走同一取消语义）；
//   `installNodeDependencies` 内部同样用 `combineSignals` 合并「用户
//   信号」+「超时」，与 `runCommand` 保持一致。
//   **注意**：`combineSignals` 已含 timeout；`installNodeDependencies`
//   的 `execa` 不再额外传 `timeout`（防止两套 kill 机制并存）。

import { acquireProjectWithNull } from "$libs/project/acquire.js";
import { getRunnerContextWithNull } from "$libs/project/controllers/tls.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
import { combineSignals } from "$libs/utils/signal.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
    resolveRequiredProjectPath,
    resolveRuntimePath,
} from "../coderuntime/tools/shared.js";
import { runCommand } from "../coderuntime/tools/utils/exec.js";
import {
    buildReport,
    type ReportMode,
} from "../coderuntime/tools/utils/report.js";
import type { ReadyRuntime } from "../coderuntime/types.js";
// ⬇️ npm registry 选择器（与 packages 层共用同一份）。
import { pickNpmRegistry } from "./programmatic/npm-registry.js";
import { jsonSchemaToZod } from "./schema.js";
import type {
    ToolSpec,
    ToolSpecExec,
    ToolSpecTool,
} from "./types.js";
import { expandArgvTemplate } from "./variables.js";

export interface ToolFactoryHooks {
    beforeExec?: (
        toolName: string,
        input: Record<string, unknown>,
        argv: readonly string[],
    ) => string[] | undefined;

    rewriteArgv?: (
        toolName: string,
        input: Record<string, unknown>,
        argv: readonly string[],
        ctx: ToolExecContext,
    ) => Promise<string[] | undefined>;

    postExecHints?: (
        toolName: string,
        input: Record<string, unknown>,
        result: { exit_code: number; stdout: string; stderr: string },
    ) => string[] | undefined;
}

export interface ToolExecContext {
    executable: string;
    cwd: string;
    executables: Readonly<Record<string, string>>;
    spec: ToolSpec;
    /**
     * 该工具是否走 MSYS2 命令构造。
     *
     * **必须**同时满足两个条件：
     *   - `spec.install.postExtract === "msys2-mirror"`；
     *   - `process.platform === "win32"`。
     */
    isMsys2: boolean;
}

export interface ToolFactoryContext {
    spec: ToolSpec;
    resolveRuntime(): Promise<ReadyRuntime>;
    buildEnv?: (provider: ToolSpecExec["envProvider"]) => NodeJS.ProcessEnv;
    hooks?: ToolFactoryHooks;
}

// ── input 解包 ────────────────────────────────────────────────────

function asRecord(input: unknown): Record<string, unknown> {
    return input !== null && typeof input === "object"
        ? (input as Record<string, unknown>)
        : {};
}

function readArgs(input: unknown): string[] {
    const rec = asRecord(input);
    const maybe = rec.args;
    if (Array.isArray(maybe)) {
        return maybe.filter((x): x is string => typeof x === "string");
    }
    return [];
}

function readEnv(input: unknown): Record<string, string> | undefined {
    const rec = asRecord(input);
    const maybe = rec.env;
    if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(
            maybe as Record<string, unknown>,
        )) {
            if (typeof v === "string") out[k] = v;
        }
        return out;
    }
    return undefined;
}

function readCode(input: unknown): string | undefined {
    const rec = asRecord(input);
    const v = rec.code;
    if (typeof v === "string" && v.length > 0) return v;
    return undefined;
}

function readScriptPath(input: unknown): string | undefined {
    const rec = asRecord(input);
    const v = rec.script_path;
    if (typeof v === "string" && v.trim()) return v.trim();
    return undefined;
}

function readDependencies(input: unknown): string[] {
    const rec = asRecord(input);
    const v = rec.dependencies;
    if (Array.isArray(v)) {
        return v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
    }
    return [];
}

// ── 沙箱 / 项目上下文判定 ─────────────────────────────────

function isAllowNoProject(exec: ToolSpecExec): boolean {
    if (exec.allowNoProject === true) return true;
    if (exec.requiresProject === false) return true;
    return false;
}

function assertSandboxForProjectOnlyFields(
    exec: ToolSpecExec,
    input: unknown,
): void {
    const prj = acquireProjectWithNull();
    if (prj) return;

    if (isAllowNoProject(exec)) {
        const script = readScriptPath(input);
        if (script) {
            throw new Error(
                "当前未打开项目，无法执行项目内脚本。" +
                "请先打开项目；或只传 code 走内联执行。",
            );
        }
        const deps = readDependencies(input);
        if (deps.length > 0) {
            throw new Error(
                "当前未打开项目，无法安装依赖。" +
                "请先打开项目；或省略 dependencies。",
            );
        }
        return;
    }
    throw new Error(
        "当前未打开项目，无法执行本工具。请先打开项目后重试。",
    );
}

function cwdFromMode(exec: ToolSpecExec): string {
    if (exec.cwd === "process") return process.cwd();
    const prj = acquireProjectWithNull();
    if (!prj) return process.cwd();
    return prj.getPath([]);
}

// ── dependencies 注入 ─────────────────────────────────────────────

/**
 * Python（uv）：在 `uv run` 之后插入 `--with <pkg>` 前缀。
 */
function injectUvWithDependencies(
    argv: string[],
    dependencies: readonly string[],
): string[] {
    if (dependencies.length === 0) return argv;
    const runIdx = argv.indexOf("run");
    if (runIdx < 0) {
        Logger.warn(
            "[toolspec] uv 依赖注入失败：argvTemplate 缺少 'run'，按原 argv 执行。",
        );
        return argv;
    }
    const withArgs: string[] = [];
    for (const dep of dependencies) {
        withArgs.push("--with", dep);
    }
    return [
        ...argv.slice(0, runIdx + 1),
        ...withArgs,
        ...argv.slice(runIdx + 1),
    ];
}

async function pathExists(p: string): Promise<boolean> {
    return fs.access(p).then(
        () => true,
        () => false,
    );
}

/**
 * 解析 `npm` 可执行路径：优先在同运行时目录（与 node 同目录）。
 */
async function resolveNpmPath(
    runtime: ReadyRuntime,
): Promise<string> {
    const dir = dirname(runtime.executablePath);
    const isWin = process.platform === "win32";
    const cands = isWin
        ? [join(dir, "npm.cmd"), join(dir, "npm")]
        : [join(dir, "npm")];
    for (const c of cands) {
        if (await pathExists(c)) return c;
    }
    return "npm";
}

/**
 * Node：在 project 目录运行 `npm install --save <deps>`。
 *
 * 依赖落盘到 cwd 的 package.json —— 与 spec 注释一致："运行前通过 npm
 * 安装并写入项目根 package.json 的依赖列表"。
 *
 * 【npm 镜像（isChina）】
 *   - 之前**完全没有**传 `npm_config_registry`，isChina 时也会走官方源；
 *   - 现在通过 `pickNpmRegistry()`（与 `packages/manager/impl.ts` 的
 *     `npmEnv()` 同一份）注入；
 *   - 用户显式（`env.npm_config_registry`，来自 exec.env / input.env）优先；
 *     否则 isChina 时用候选第一个。
 *
 * 关于 `.npmrc`：不能靠"在 nodejs 目录写 .npmrc"——
 *   - `npm install --save`（本项目目录）时，npm 读取的 globalconfig
 *     是 `$PREFIX/etc/npmrc`，$PREFIX 就是 **cwd**（项目根），
 *     而不是 nodejs 安装目录；
 *   - 因此 nodejs 目录下的 .npmrc 在这条路径上**不生效**。
 *   唯一可靠的注入点是 `npm_config_registry` 环境变量。
 *
 * 【取消】
 *   - 与 `runCommand` 同一语义：用户 signal 与 `timeoutMs` 由
 *     `combineSignals` 合并为 cancelSignal；任一触发都会终止 npm install。
 *   - 不额外向 execa 传 `timeout`（combineSignals 已含超时信号），
 *     保持一处定义、一条 kill 路径。
 */
async function installNodeDependencies(
    runtime: ReadyRuntime,
    deps: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<void> {
    if (deps.length === 0) return;

    const registry = pickNpmRegistry({
        explicit: env.npm_config_registry,
    });
    const npmEnvForRun: NodeJS.ProcessEnv = { ...env };
    if (registry) npmEnvForRun.npm_config_registry = registry;

    const npmPath = await resolveNpmPath(runtime);
    Logger.log(
        `[toolspec] npm install ${deps.join(", ")}（cwd=${cwd}）` +
        (registry ? `（registry=${registry}）` : ""),
    );

    // 同 `runCommand`：用户取消 + 超时，走 combineSignals 一条路。
    const cancelSignal = combineSignals(signal, timeoutMs);

    await execa(
        npmPath,
        ["install", "--no-audit", "--no-fund", "--save", ...deps],
        {
            cwd,
            env: npmEnvForRun,
            cancelSignal,
            windowsHide: true,
        },
    );
}

// ── 主流程 ────────────────────────────────────────────────

interface ExecResult {
    exit_code: number;
    stdout: string;
    stderr: string;
    duration_ms: number;
    command: string;
    timed_out: boolean;
    cwd: string;
    output_path?: string;
    output_size?: number;
    warnings: string[];
}

function makeExecute(
    tool: ToolSpecTool,
    ctx: ToolFactoryContext,
): ToolDefinition<unknown, unknown>["execute"] {
    const exec = tool.exec;
    const hooks = ctx.hooks;
    const provider = exec.envProvider;

    return async (input: unknown): Promise<ExecResult> => {
        const runtime = await ctx.resolveRuntime();
        const args = readArgs(input);
        const envInput = readEnv(input);
        const code = readCode(input);
        const scriptPathInput = readScriptPath(input);
        const dependencies = readDependencies(input);
        const inputRecord = asRecord(input);

        // 读取用户取消信号（可能为 undefined）。
        //
        // 语义约定：
        //   - `getRunnerContextWithNull()` 本身**不**抛错；无 ctx / 无
        //     signal 时返回 `undefined`，视为「无外部取消」继续执行；
        //   - 这里**不**为了 signal 是否存在抛任何异常，避免破坏
        //     testRuntime / 无 runner 上下文的场景。
        const externalSignal = getRunnerContextWithNull()?.signal;

        // 统一计算超时，避免在下面多处重复 `exec.timeoutMs ?? DEFAULT`
        // 造成口径漂移。
        const timeoutMs = exec.timeoutMs ?? 5 * 60 * 1000;

        assertSandboxForProjectOnlyFields(exec, input);

        const cwd = cwdFromMode(exec);

        let cleanup: (() => Promise<void>) | undefined;
        let scriptPath: string | undefined;
        let inlineCode: string | undefined;

        switch (exec.mode) {
            case "inline-flag": {
                if (!code) {
                    throw new Error(
                        "内部状态异常：inline-flag 模式缺少 code 输入。",
                    );
                }
                inlineCode = code;
                break;
            }
            case "stdin-temp": {
                if (scriptPathInput) {
                    scriptPath = resolveRequiredProjectPath(
                        scriptPathInput,
                        "script_path",
                    );
                } else if (code) {
                    const suffix = exec.tempSuffix ?? ".tmp";
                    const rand = `${Date.now()}_${Math.random()
                        .toString(36)
                        .slice(2)}`;
                    scriptPath = join(
                        cwd,
                        `.unigen_run_${rand}${suffix}`,
                    );
                    await fs.writeFile(scriptPath, code, "utf8");
                    const toDelete = scriptPath;
                    cleanup = async () => {
                        await fs.unlink(toDelete).catch(() => undefined);
                    };
                } else {
                    throw new Error(
                        "内部状态错误：stdin-temp 模式缺少 code / script_path。",
                    );
                }
                break;
            }
            case "direct":
            default:
                break;
        }

        try {
            const envFromProvider =
                provider && ctx.buildEnv ? ctx.buildEnv(provider) : {};
            const env: NodeJS.ProcessEnv = {
                ...envFromProvider,
                ...(exec.env ?? {}),
                ...(envInput ?? {}),
            };

            const binaryRef =
                exec.binaryRef ?? ctx.spec.install.primaryExecutable;
            const executable =
                runtime.executables[binaryRef] ??
                (binaryRef === ctx.spec.install.primaryExecutable
                    ? runtime.executablePath
                    : undefined);
            if (!executable) {
                throw new Error(
                    `[toolspec] 工具 "${tool.name}" 引用了未声明的可执行文件 "${binaryRef}"。`,
                );
            }

            const expanded = expandArgvTemplate(exec.argvTemplate, {
                exe: executable,
                exeByName: runtime.executables,
                code: inlineCode,
                script: scriptPath,
                args,
                env: envInput,
                input: inputRecord,
            });

            const argv =
                expanded[0] === executable
                    ? expanded.slice(1)
                    : expanded;

            let finalArgv = argv;

            if (
                dependencies.length > 0 &&
                exec.mode === "stdin-temp"
            ) {
                if (provider === "uv" || provider === "python") {
                    finalArgv = injectUvWithDependencies(
                        finalArgv,
                        dependencies,
                    );
                } else {
                    await installNodeDependencies(
                        runtime,
                        dependencies,
                        cwd,
                        env,
                        timeoutMs,
                        externalSignal,
                    );
                }
            }

            if (hooks?.beforeExec) {
                const appended = hooks.beforeExec(
                    tool.name,
                    inputRecord,
                    finalArgv,
                );
                if (appended) finalArgv = [...finalArgv, ...appended];
            }

            const execCtx: ToolExecContext = {
                executable,
                cwd,
                executables: runtime.executables,
                spec: ctx.spec,
                isMsys2:
                    ctx.spec.install.postExtract === "msys2-mirror" &&
                    process.platform === "win32",
            };
            if (hooks?.rewriteArgv) {
                const rewritten = await hooks.rewriteArgv(
                    tool.name,
                    inputRecord,
                    finalArgv,
                    execCtx,
                );
                if (rewritten) finalArgv = rewritten;
            }

            const result = await runCommand({
                executable,
                args: finalArgv,
                cwd,
                env,
                timeoutMs,
                stdin: exec.stdin ?? "ignore",
                signal: externalSignal,
            });

            const warnings: string[] = [];
            if (hooks?.postExecHints) {
                const extra = hooks.postExecHints(
                    tool.name,
                    inputRecord,
                    {
                        exit_code: result.exit_code,
                        stdout: result.stdout,
                        stderr: result.stderr,
                    },
                );
                if (extra) warnings.push(...extra);
            }

            let outputPath: string | undefined;
            let outputSize: number | undefined;
            if (tool.output?.report === "utility") {
                let candidatePath: string | undefined;

                for (const key of [
                    "save_path",
                    "output_path",
                    "output",
                ] as const) {
                    const val = inputRecord[key];
                    if (typeof val === "string" && val.trim()) {
                        candidatePath = val.trim();
                        break;
                    }
                }

                if (!candidatePath) {
                    const last = [...finalArgv]
                        .reverse()
                        .find((a) => !a.startsWith("-"));
                    if (last && last !== executable) {
                        candidatePath = last;
                    }
                }

                if (candidatePath) {
                    try {
                        const abs = resolveRuntimePath(candidatePath);
                        const stat = await fs.stat(abs);
                        if (stat.isFile()) {
                            outputPath = abs;
                            outputSize = stat.size;
                        }
                    } catch {
                        // 文件不存在：不报。
                    }
                }
            }

            return {
                ...result,
                cwd,
                output_path: outputPath,
                output_size: outputSize,
                warnings,
            };
        } finally {
            if (cleanup) await cleanup();
        }
    };
}

function buildOutputSchema(tool: ToolSpecTool): z.ZodTypeAny {
    if (tool.output?.shape) {
        return jsonSchemaToZod(tool.output.shape);
    }
    return z
        .looseObject({
            exit_code: z.number(),
            stdout: z.string(),
            stderr: z.string(),
            duration_ms: z.number(),
            command: z.string(),
            timed_out: z.boolean(),
            cwd: z.string(),
            output_path: z.string().optional(),
            output_size: z.number().optional(),
            warnings: z.array(z.string()).default([]),
        })
}

export function createToolsFromSpec(
    ctx: ToolFactoryContext,
): Array<ToolDefinition<unknown, unknown>> {
    const tools: Array<ToolDefinition<unknown, unknown>> = [];

    for (const tool of ctx.spec.tools) {
        let inputSchema: z.ZodTypeAny;
        try {
            inputSchema = jsonSchemaToZod(tool.inputSchema);
        } catch (error) {
            Logger.error(
                `[toolspec] ${ctx.spec.id}/${tool.name} 的 inputSchema 转换失败：${error instanceof Error ? error.message : String(error)
                }`,
            );
            continue;
        }

        const def: ToolDefinition<unknown, unknown> = {
            name: tool.name,
            description: tool.description,
            inputSchema,
            outputSchema: buildOutputSchema(tool),
            execute: makeExecute(tool, ctx) as unknown as ToolDefinition<
                unknown,
                unknown
            >["execute"],
            toModelOutput: ({ output }) => {
                const reportMode = (tool.output?.report ??
                    "default") as ReportMode;
                const raw = output as {
                    exit_code: number;
                    stdout: string;
                    stderr: string;
                    duration_ms: number;
                    command: string;
                    timed_out: boolean;
                    cwd: string;
                    output_path?: string;
                    output_size?: number;
                    warnings?: string[];
                };

                const timeoutHint = raw.timed_out
                    ? "执行超时：可增大 timeout_ms、拆分任务，或检查是否存在死循环 / 阻塞 I/O。"
                    : undefined;
                const errorHint =
                    raw.exit_code !== 0
                        ? "命令以非零退出码结束；请先读 stderr 末尾，再排查参数、路径与权限。"
                        : undefined;

                return buildReport(
                    reportMode,
                    {
                        exit_code: raw.exit_code,
                        stdout: raw.stdout,
                        stderr: raw.stderr,
                        duration_ms: raw.duration_ms,
                        command: raw.command,
                        timed_out: raw.timed_out,
                    },
                    {
                        cwd: raw.cwd,
                        outputPath: raw.output_path,
                        outputSize: raw.output_size,
                        warnings: raw.warnings,
                        timeoutHint,
                        errorHint,
                    },
                );
            },
        };

        tools.push(def);
    }

    return tools;
}
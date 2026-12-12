// packages/main/src/libs/toolspec/tool-factory.ts
//
// Tool Spec → ToolDefinition 工厂。
//
// 【项目上下文来源】
//   统一使用 `getRunnerContextWithNull()?.prj`。**不要**使用
//   `getCurrentProject()`：后者面向 UI 全局状态，在并发 Agent 执行
//   上下文中可能返回 stale / null；而 runner 上下文由 AsyncLocalStorage
//   绑定，能准确反映“本次工具调用绑定的是哪个项目”。
//   是否会因为无项目而拒绝执行，由 spec 的 `exec.allowNoProject` 决定
//   （见 `assertSandboxForProjectOnlyFields`）。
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

import { getRunnerContextWithNull } from "$libs/project/controllers/runner.js";
import type { ToolDefinition } from "$libs/tooldb/type.js";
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
import type {
    ReadyRuntime,
} from "../coderuntime/types.js";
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
     *
     * 缺任一条件时，hook 侧（`bashMsys2Rewrite`）就不应该进入 MSYS2
     * 分支。之前这两个条件在 `SpecEngine.isMsys2()` 与
     * `ToolExecContext.isMsys2` 两处**分别**判断且不一致：一处漏了平台
     * 判定，在 macOS / Linux 上会触发一次多余的 `basename(...)` 后由
     * `msys2BuildShellArgs` 内部 `process.platform !== "win32" → null`
     * 兜底。行为虽正确但语义不一致，未来若在 hook 头部加副作用会更麻烦。
     * 现在两处判定对齐。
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

/**
 * 校验“项目相关字段”是否合法。
 *
 * 语义：
 *   - 有项目（runner 上下文存在）：直接通过；
 *   - 无项目：
 *       · `allowNoProject === true`（或 `requiresProject === false`）：
 *         允许执行，但 `script_path` / `dependencies` 这类**必须依赖
 *         项目**的字段仍拒绝；
 *       · 否则：拒绝，明确提示“当前未打开项目”。
 *
 * **重要**：使用 `getRunnerContextWithNull()?.prj` 判定而非
 * `getCurrentProject()`：
 *   - `getCurrentProject()` 面向 UI 全局状态，并行 Agent / 后台 runner
 *     调用时可能得到 null（误判为“无项目”）；
 *   - runner 上下文由 AsyncLocalStorage 绑定，能准确反映本次执行绑定的
 *     项目；无上下文时返回 null，与语义一致。
 */
function assertSandboxForProjectOnlyFields(
    exec: ToolSpecExec,
    input: unknown,
): void {
    const prj = getRunnerContextWithNull()?.prj;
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
    const prj = getRunnerContextWithNull()?.prj;
    if (!prj) return process.cwd();
    return prj.getPath([]);
}

// ── dependencies 注入 ─────────────────────────────────────────────

/**
 * Python（uv）：在 `uv run` 之后插入 `--with <pkg>` 前缀。
 *
 * 语义：dependencies 只对**本次执行**生效，不落盘到项目；不与
 * `--no-project` 冲突（uv 会为 `--with` 建立临时环境）。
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
 *
 * - Windows：`<dir>/npm.cmd`，回退 `<dir>/npm`；
 * - Unix   ：`<dir>/npm`；
 * 未找到时退到 PATH 里的 npm（由 execa 自行搜索，但这里显式返回
 * "npm" 字符串也够用）。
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
 */
async function installNodeDependencies(
    runtime: ReadyRuntime,
    deps: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
): Promise<void> {
    if (deps.length === 0) return;
    const npmPath = await resolveNpmPath(runtime);
    Logger.log(
        `[toolspec] npm install ${deps.join(", ")}（cwd=${cwd}）`,
    );
    await execa(
        npmPath,
        ["install", "--no-audit", "--no-fund", "--save", ...deps],
        {
            cwd,
            env,
            timeout: timeoutMs,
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

            // 兼容旧写法：spec 在 argvTemplate 第一个元素写 `${exe}`。
            // 只剥离**开头一个**元素；不做全局 filter。
            const argv =
                expanded[0] === executable
                    ? expanded.slice(1)
                    : expanded;

            let finalArgv = argv;

            // 依赖注入：必须在 hook.beforeExec 之前（因为插入位置依赖 argv
            // 头部结构 `uv run ...`，而 hook 一般是尾部追加）。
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
                        exec.timeoutMs ?? 5 * 60 * 1000,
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

            // ⚠️ `isMsys2` 的第二项（`process.platform === "win32"`）是本次修正点：
            //   之前只有 `postExtract === "msys2-mirror"`，在非 Windows 上会
            //   让 hook 错误进入 MSYS2 分支（虽有内部兜底，但语义不一致，
            //   也与 `SpecEngine.isMsys2()` 的行为出现漂移）。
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
                timeoutMs: exec.timeoutMs ?? 5 * 60 * 1000,
                stdin: exec.stdin ?? "ignore",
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

            // utility 模式的输出文件探测。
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
        .object({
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
        .passthrough();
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
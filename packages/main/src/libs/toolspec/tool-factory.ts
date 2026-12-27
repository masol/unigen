// packages/main/src/libs/toolspec/tool-factory.ts
//
// Tool Spec → ToolDefinition 工厂。
//
// 【关键约定】
//   1. argv 兼容处理：只剥离开头一个 `${exe}`，避免误删参数；
//   2. utility 模式的输出文件探测：优先从 `input.save_path / output_path /
//      output` 取，再回退到「argv 最后一个非 flag token」；
//   3. `dependencies` 的实际语义：
//        - Python（envProvider === "uv" / "python"）：在 `uv run` 后注入
//          多个 `--with <pkg>`，临时环境隔离注入；
//        - Node.js（envProvider === "none" 且 stdin-temp / script-file）：通过同运行时
//          的 npm 安装到 project 目录（npm install --save）；
//        - 其它：暂不支持（显式抛错，避免静默丢失依赖）。
//
// 【npm 镜像（isChina）+ npm 全局落地（**本轮新增**）】
//   `installNodeDependencies` 里通过 `pickNpmRegistry()` 注入
//   `npm_config_registry`——与 `$libs/packages/manager/impl.ts` 的
//   `npmEnv()` 共用同一份选择逻辑；避免两处各自 isChina 分支出现漂移。
//
//   **本轮新增**：`installNodeDependencies` 的 `env` 里再注入
//   `npm_config_prefix` / `npm_config_cache` —— 让 `npm install --save`
//   时的 cache 也落到 `<runtime>/code/packages/npm/_cache`（而不是用户
//   home）；同时若运行时侧的 `syncNpmProcessEnv` 未生效（例如冷启动 /
//   测试场景），本层也能独立兜底 —— **让工具层始终不依赖 manager 侧面
//   是否先跑过**。
//
//   `--save` 是写项目根 `package.json`，与 npm prefix 无关；但 `npm` 进程
//   仍会读 `cache`（tarball 下载 / `_cacache/` 缓存）；默认走 `~/.npm`。
//   把 cache 指到 runtime 目录消除用户 home 污染。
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
//
// 【环境变量构造（按平台 + 模板展开）】
//   最终传给子进程的 env 由以下层次合成：
//     provider（uv 等注入） → exec.env → exec.envByPlatform
//     → spec 级 envPrependByPlatform
//     → 已就绪工具 bin 目录（前置到 PATH）
//     → input.env
//   其中模板变量支持 ${runtime.rootDir} / ${runtime.exeDir} /
//   ${runtime.exe} / ${pathSep} / ${osEnv:NAME}。准备库路径（例如
//   LD_LIBRARY_PATH）用 envPrependByPlatform，避免手动拼接漏分隔符 /
//   空值尾巴；Windows 上环境变量名大小写不敏感的问题由 setEnvValue
//   统一收敛。
//
// 【已就绪工具 bin 目录前置（getReadyBinDirs） —— 与 runCommand 的双保险】
//   `runCommand`（`coderuntime/tools/utils/exec.ts`）里**也**做了一次
//   manager dirs 前置 —— 用于覆盖「不走 createToolsFromSpec」的 proc 层
//   工具（`run_bash` 等由 `tooldb/tools/proc/index.ts` 注册的实现）。
//
//   本文件（`tool-factory`）这一层**保留**，因为：
//     1. `installNodeDependencies` 走 execa **不**经 `runCommand` —— 它
//        需要 env 里**已经**含 manager dirs，否则 `npm install` 的子
//        进程看不到 `uv`/`ffmpeg` 等「已就绪工具」的 bin 目录；
//     2. spec 级 `envPrependByPlatform` 与 manager dirs 的**顺序**需要在
//        这一层决定（spec 先 → manager 后，让 manager 优先于 spec ——
//        见下方 makeExecute 里的注释）；
//     3. `runCommand` 层做了 dedupe（已存在的目录不重复前置），两处都做
//        不会有副作用。
//
//   **潜在陷阱**：如果 `ctx.getReadyBinDirs` 未注入（单测 / 直接跑）→
//   这一层跳过 → `installNodeDependencies` 的 execa 里 manager dirs
//   缺失。生产路径 `ToolRegistrar.register` 会**必**传该回调（见
//   `coderuntime/manager/registrar.ts`），因此生产上不会触发。
//
// 【stdin-temp retention（改写）】
//   `stdin-temp` 的内联 `code`：
//     - **有当前项目**：写入项目 `.unigen/scripts/<tool.name>_<rand>
//       <suffix>` 并**保留**，与 `script-file` 模式对齐；
//     - **没有当前项目**：**不**写任何脚本文件（避免污染主进程 cwd 下的
//       `.unigen/scripts`），改为使用 spec 的 `exec.noProjectArgvTemplate`
//       将 `code` 直接作为命令行参数传给运行时（如 `node -e <code>` /
//       `uv run --no-project python -c <code>`）。
//
//   有项目时保留脚本的原因：
//     - 便于审计 / 复现（"这个 LLM 到底跑了什么"可以事后查）；
//     - 与 script-file / blender 的内联 script 保留策略一致；
//     - 代价：`.unigen/scripts/` 会持续累积，属可接受的产品 trade-off。
//
//   无项目时直接传命令行而不是落盘，原因：
//     - 此时通常是运行时测试 / 一次性内联验证，没有“项目文件”这个审计载体；
//     - 主进程 cwd 可能是任意目录，落 `.unigen/scripts` 会干扰预料外目录；
//     - 直接走 `-e` / `-c` 不产生项目内副作用。
//
// 【description 的动态解析（本轮新增）】
//   `ToolFactoryHooks.resolveDescription`（同步）在创建每个 ToolDefinition
//   时对 `tool.description` 求值一次。典型案例：`run_bash` 的
//   `${sys.brief}` 占位符由 `builtin-hooks.ts` 展开为 OS / 架构 / 包管理器
//   的「本机环境」简介。
//
//   缺省 / 未提供 hook 时描述原样透传 —— 对已有 spec 零影响。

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
// ⬇️ 共用版本：`findEnvKeyIn` / `prependDirsToPath` 在 shared.ts（PATH 注入
//    的公共 primitive；与 `exec.ts` 无重复实现）。
import {
    findEnvKeyIn,
    prependDirsToPath,
} from "../coderuntime/tools/shared.js";
import { runCommand } from "../coderuntime/tools/utils/exec.js";
import {
    buildReport,
    type ReportMode,
} from "../coderuntime/tools/utils/report.js";
import type { ReadyRuntime } from "../coderuntime/types.js";
// ⬇️ npm registry 选择器 + npm 全局目录（与 packages 层共用同一份）。
import {
    npmCacheDir,
    npmGlobalPrefixDir,
    pickNpmRegistry,
} from "./programmatic/npm-registry.js";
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

    /**
     * 创建 ToolDefinition 前解析 / 展开描述文本。
     *
     * - **必须同步**：`createToolsFromSpec` 目前是同步函数；若将来需要
     *   async 展开（例如网络探测），应改成 `async` 并 await 调用点
     *   （`ToolRegistrar.register` / `unregister`）。
     * - 返回值直接作为 `ToolDefinition.description`。
     * - **未提供 / 未使用 → 原样透传** `tool.description`（零副作用）。
     *
     * 典型用途：把 spec 中难以静态表述的「本机环境」注入到描述里
     * （见 `builtin-hooks.ts#bashDescription` —— 将 `${sys.brief}` 展开为
     * OS / 架构 / 包管理器信息）。
     */
    resolveDescription?: (
        toolName: string,
        description: string,
    ) => string;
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
    /**
     * 已就绪工具运行时的 bin 目录清单（前置到 PATH，供 bash 等「调度器」
     * 直接按裸名调用 npm / uv / ffmpeg 等）。
     *
     * 由 `coderuntime` manager 注入（该端带 5 秒 TTL 缓存，故**不必**
     * 本层再做缓存）；本层在每次 execute 前调一次并把结果 prepend 到
     * PATH。缺失 / 抛错时静默跳过——PATH 注入是**增强**，不是正确性
     * 依赖。
     *
     * 为什么是每次 execute 都调，而不在 `createToolsFromSpec` 时隙掉：
     *   - TOOL DEFINITION 是创建期编好的（then 后续每次执行复用同一
     *     def）；如果创建期取过一份，后续用户启停 / 安装完成后就**不**
     *     会反映出来；
     *   - manager 的 TTL 缓存（5 秒）已经足够廉价；本层只需透传。
     */
    getReadyBinDirs?: () => Promise<string[]>;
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

/**
 * 读取脚本内容。
 *
 * `script-file` 模式使用 `script` 字段；为兼容也接受 `code`。
 */
function readScriptContent(input: unknown): string | undefined {
    const rec = asRecord(input);
    const v = rec.script;
    if (typeof v === "string" && v.length > 0) return v;
    return readCode(input);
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

/**
 * 读取用户传入的 `timeout_ms`；无效 / 缺省时回退到 spec 的 `exec.timeoutMs`。
 */
function readTimeoutMs(input: unknown, fallback: number): number {
    const rec = asRecord(input);
    const v = rec.timeout_ms;
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
    return fallback;
}

// ── 运行期环境变量辅助（按平台 + 模板展开） ──────────────

interface RuntimeEnvVars {
    /** ReadyRuntime.rootDir：安装根目录 / 系统运行时所在目录。 */
    rootDir: string;
    /** 主可执行文件所在目录。 */
    exeDir: string;
    /** 主可执行文件绝对路径。 */
    exe: string;
    /** 平台环境变量列表分隔符（Windows = `;`，其它 = `:`）。 */
    pathSep: string;
}

function pickPlatformValue<T>(
    map: Record<string, T> | undefined,
    platform: NodeJS.Platform,
    arch: NodeJS.Architecture,
): T | undefined {
    if (!map) return undefined;
    const composite = `${platform}-${arch}`;
    if (composite in map) return map[composite];
    if (platform in map) return map[platform];
    if ("default" in map) return map.default;
    return undefined;
}

function buildRuntimeEnvVars(runtime: ReadyRuntime): RuntimeEnvVars {
    return {
        rootDir: runtime.rootDir,
        exeDir: dirname(runtime.executablePath),
        exe: runtime.executablePath,
        pathSep: process.platform === "win32" ? ";" : ":",
    };
}

/**
 * 展开 env 值里的运行期模板变量。
 *
 * 支持的占位符：
 *   - `${runtime.rootDir}`：ReadyRuntime.rootDir
 *   - `${runtime.exeDir}`：主可执行文件所在目录
 *   - `${runtime.exe}`：主可执行文件绝对路径
 *   - `${pathSep}`：平台环境变量列表分隔符
 *   - `${osEnv:NAME}`：当前进程的 process.env[NAME]（不存在则为空串）
 *
 * 未识别的占位符原样保留，便于排查拼写错误。
 */
function expandEnvTemplate(
    template: string,
    vars: RuntimeEnvVars,
    osEnv: NodeJS.ProcessEnv = process.env,
): string {
    return template.replace(/\$\{([^{}]+)\}/g, (match, expr: string) => {
        if (expr === "runtime.rootDir") return vars.rootDir;
        if (expr === "runtime.exeDir") return vars.exeDir;
        if (expr === "runtime.exe") return vars.exe;
        if (expr === "pathSep") return vars.pathSep;
        if (expr.startsWith("osEnv:")) {
            const name = expr.slice("osEnv:".length);
            return osEnv[name] ?? "";
        }
        return match;
    });
}

function expandEnvRecord(
    record: Record<string, string> | undefined,
    vars: RuntimeEnvVars,
): Record<string, string> {
    if (!record) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
        out[key] = expandEnvTemplate(value, vars);
    }
    return out;
}

function setEnvValue(
    env: NodeJS.ProcessEnv,
    key: string,
    value: string,
): void {
    // Windows 上环境变量名大小写不敏感（process.env 里常见 `Path`）；
    // 统一落到已有 key 上，避免同时出现 `Path` / `PATH` 两个条目。
    //
    // `findEnvKeyIn` 来自 `coderuntime/tools/shared.ts`（同款逻辑）。
    const targetKey =
        findEnvKeyIn(env, key) ??
        findEnvKeyIn(process.env, key) ??
        key;
    env[targetKey] = value;
}

/**
 * 把模板化的目录列表 prepend 到列表型环境变量（PATH / LD_LIBRARY_PATH /
 * DYLD_LIBRARY_PATH 等）。
 *
 * 语义：
 *   - 每一项先做 `expandEnvTemplate`，空项丢弃；
 *   - 已有值从当前增量 env 取；没有则取 process.env 里的原始值
 *     （大小写不敏感匹配，Windows 友好）；
 *   - 最终按平台分隔符 join，并做去重（保留首次出现顺序）；
 *   - 原值会被拆成列表段一并参与去重。
 */
function applyEnvPrepend(
    target: NodeJS.ProcessEnv,
    prepend: Record<string, string[]> | undefined,
    vars: RuntimeEnvVars,
): void {
    if (!prepend) return;
    for (const [varName, entries] of Object.entries(prepend)) {
        if (!Array.isArray(entries) || entries.length === 0) continue;

        const resolved = entries
            .map((entry) => expandEnvTemplate(entry, vars))
            .filter((entry) => entry.length > 0);
        if (resolved.length === 0) continue;

        const existingKey =
            findEnvKeyIn(target, varName) ??
            findEnvKeyIn(process.env, varName) ??
            varName;
        const base =
            target[existingKey] ?? process.env[existingKey] ?? "";

        const parts: string[] = [...resolved];
        if (base) {
            parts.push(...base.split(vars.pathSep));
        }

        const seen = new Set<string>();
        const deduped = parts.filter((part) => {
            if (!part) return false;
            if (seen.has(part)) return false;
            seen.add(part);
            return true;
        });

        target[existingKey] = deduped.join(vars.pathSep);
    }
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
 * 【npm 镜像（isChina）+ 全局目录（本轮新增）】
 *   - 之前**完全没有**传 `npm_config_registry`，isChina 时也会走官方源；
 *     现在通过 `pickNpmRegistry()`（与 `packages/manager/impl.ts` 的
 *     `npmEnv()` 同一份）注入；
 *   - 本轮新增注入 `npm_config_prefix` / `npm_config_cache`（走
 *     `npmGlobalPrefixDir()` / `npmCacheDir()`）—— 让 `npm install`
 *     的 cache 落到 `<runtime>/code/packages/npm/_cache`，而不是
 *     `~/.npm`；
 *     · `--save` 落点仍是项目 package.json（与本层 prefix 无关）；
 *     · prefix 用于可能的 `npm ls` / 全局操作一致性（如果 npm 内部因
 *       `--save` 临时探查 prefix，也会走到我们的目录里）。
 *   - 用户显式（`env.npm_config_registry` / `env.npm_config_prefix` /
 *     `env.npm_config_cache`）优先；否则 isChina 时用候选第一个；否则
 *     用我们的 runtime 目录。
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
 *
 * 【PATH】
 *   这个函数走 execa **不**经 runCommand —— 所以 env 里必须**已经**含
 *   manager dirs；这由 makeExecute 里在调本函数前 makeExecute 的 env 构造
 *   保证（spec prepend 后紧跟着 `prependDirsToPath(env, readyDirs)`）。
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

    // 本轮新增：让 npm 的 prefix / cache 落到 runtime 目录。
    //   - prefix：npm 内部可能的全局探查（安全网）走 runtime；
    //   - cache：tarball 缓存不污染用户 home。
    // 尊重用户显式值（大小写不敏感，用 setEnvValue 归一化）。
    if (!env.npm_config_prefix?.trim()) {
        setEnvValue(npmEnvForRun, "npm_config_prefix", npmGlobalPrefixDir());
    }
    if (!env.npm_config_cache?.trim()) {
        setEnvValue(npmEnvForRun, "npm_config_cache", npmCacheDir());
    }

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
    /** 最终使用的脚本文件（stdin-temp / script-file 模式，均保留）。 */
    script_path?: string;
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
        const scriptContent = readScriptContent(input);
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
        // 造成口径漂移。用户 input.timeout_ms 优先。
        const timeoutMs = readTimeoutMs(
            input,
            exec.timeoutMs ?? 5 * 60 * 1000,
        );

        assertSandboxForProjectOnlyFields(exec, input);

        const cwd = cwdFromMode(exec);
        const hasProject = acquireProjectWithNull() !== null;

        // ── 脚本落盘策略 ──
        //
        // 有当前项目：`stdin-temp` / `script-file` 的内联代码写入项目
        // `.unigen/scripts/` 并**保留**（便于审计 / 复现）。
        //
        // 没有当前项目：**不**把脚本写到主进程 cwd（之前会污染
        // `process.cwd()/.unigen/scripts`）。只在 `code` / `script` 存在时，
        // 通过 spec 的 `exec.noProjectArgvTemplate` 把代码作为命令行参数
        // 直接传给运行时（如 `node -e ...` / `uv run --no-project python -c ...`）。
        //
        // `script_path` 输入仍要求项目上下文（由
        // `assertSandboxForProjectOnlyFields` 先行拒绝）。
        let scriptPath: string | undefined;
        let inlineCode: string | undefined;
        let useNoProjectInline = false;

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
                    if (!hasProject) {
                        useNoProjectInline = true;
                        inlineCode = code;
                    } else {
                        const suffix = exec.tempSuffix ?? ".tmp";
                        const rand = `${Date.now()}_${Math.random()
                            .toString(36)
                            .slice(2)}`;
                        const scriptDir = join(cwd, ".unigen", "scripts");
                        await fs.mkdir(scriptDir, { recursive: true });
                        scriptPath = join(
                            scriptDir,
                            `${tool.name}_${rand}${suffix}`,
                        );
                        await fs.writeFile(scriptPath, code, "utf8");
                        // 刻意 **不** 删除：保留便于审计 / 复现（见上方注释）。
                    }
                } else {
                    throw new Error(
                        "内部状态错误：stdin-temp 模式缺少 code / script_path。",
                    );
                }
                break;
            }
            case "script-file": {
                if (scriptPathInput) {
                    scriptPath = resolveRequiredProjectPath(
                        scriptPathInput,
                        "script_path",
                    );
                } else if (scriptContent) {
                    if (!hasProject) {
                        useNoProjectInline = true;
                        inlineCode = scriptContent;
                    } else {
                        const suffix = exec.tempSuffix ?? ".tmp";
                        const rand = `${Date.now()}_${Math.random()
                            .toString(36)
                            .slice(2)}`;
                        const scriptDir = join(cwd, ".unigen", "scripts");
                        await fs.mkdir(scriptDir, { recursive: true });
                        scriptPath = join(
                            scriptDir,
                            `${tool.name}_${rand}${suffix}`,
                        );
                        await fs.writeFile(
                            scriptPath,
                            scriptContent,
                            "utf8",
                        );
                        // 刻意不设置 cleanup：脚本文件保留在项目内，便于审计 / 复用。
                    }
                } else {
                    throw new Error(
                        "script-file 模式需要提供 script_path（推荐）或 script。",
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
            const runtimeEnvVars = buildRuntimeEnvVars(runtime);

            const envFromExec = expandEnvRecord(exec.env, runtimeEnvVars);
            const envFromPlatform = expandEnvRecord(
                pickPlatformValue(
                    exec.envByPlatform,
                    process.platform,
                    process.arch,
                ),
                runtimeEnvVars,
            );

            const env: NodeJS.ProcessEnv = { ...envFromProvider };
            for (const [key, value] of Object.entries(envFromExec)) {
                setEnvValue(env, key, value);
            }
            for (const [key, value] of Object.entries(envFromPlatform)) {
                setEnvValue(env, key, value);
            }

            // ── PATH 注入顺序（见文件头“环境变量构造”） ──
            //
            //   1) spec 级 `envPrependByPlatform`（如 Blender 的 DLL 路径）；
            //   2) manager 的已就绪 bin 目录（node / uv / ffmpeg / aria2 /
            //      npm 等）—— 后 prepend → 在 PATH 序列里**更前**。
            //
            // 两个 prepend 都在 PATH 头部操作；顺序决定优先级（越晚 prepend
            // 越靠前）。**有意**让 manager 的目录排在 spec 的目录前（内部
            // 工具应能优先命中）。spec 显式的 LD_LIBRARY_PATH / 非 PATH 类
            // 前置不受影响（不同变量）。
            //
            // `prependDirsToPath` 内部做了 dedupe（原 PATH 已有则跳过），
            // 不会重复前置。**这个**注入在 `runCommand` 里也做了一次（用于
            // proc 层 run_bash 等**不**走 createToolsFromSpec 的工具），
            // 两边 dedupe 后无副作用；本层保留是为 `installNodeDependencies`
            // 的 execa 也能看到 manager dirs（见文件头注释）。
            applyEnvPrepend(
                env,
                pickPlatformValue(
                    exec.envPrependByPlatform,
                    process.platform,
                    process.arch,
                ),
                runtimeEnvVars,
            );

            if (ctx.getReadyBinDirs) {
                try {
                    const readyDirs = await ctx.getReadyBinDirs();
                    if (readyDirs.length > 0) {
                        prependDirsToPath(env, readyDirs);
                    }
                } catch (error) {
                    // 不阻断：PATH 注入是增强，不是正确性依赖。
                    Logger.warn(
                        `[toolspec] 读取已就绪工具 bin 目录失败，跳过 PATH 注入：${error instanceof Error ? error.message : String(error)
                        }`,
                    );
                }
            }

            if (envInput) {
                for (const [key, value] of Object.entries(envInput)) {
                    setEnvValue(env, key, value);
                }
            }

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

            const template = useNoProjectInline
                ? exec.noProjectArgvTemplate
                : exec.argvTemplate;
            if (!template) {
                throw new Error(
                    `[toolspec] 工具 "${tool.name}" 在当前未打开项目时` +
                    `无法将内联代码直接传给命令行：spec 缺少 ` +
                    `exec.noProjectArgvTemplate。`,
                );
            }

            const expanded = expandArgvTemplate(template, {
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
                (exec.mode === "stdin-temp" || exec.mode === "script-file")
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
                script_path: scriptPath,
                output_path: outputPath,
                output_size: outputSize,
                warnings,
            };
        } finally {
            // 无 cleanup —— 有项目时 `stdin-temp` 与 `script-file` 均保留在
            // 项目 `.unigen/scripts/` 下供审计；无项目时根本不写文件。
            // 不再执行后删除。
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
            script_path: z.string().optional(),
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

        // ── description 动态展开（本轮新增） ──
        //
        // 由 hooks.resolveDescription 提供（同步）。缺省时**原样透传** ——
        // 对未使用该 hook 的 spec 零影响（包括 run_python / run_node /
        // run_ffmpeg 等，它们的描述里没有 `${sys.brief}`）。
        //
        // 典型用途：`run_bash` 的描述里 `${sys.brief}` 占位符 → 由
        // `builtin-hooks.ts` 展开为 OS / 架构 / 包管理器的「本机环境」简介
        // （见 `bash.runtime.ts#buildBashSystemBrief`）。
        //
        // 为什么不做 async：`createToolsFromSpec` 是同步函数，且本 hook 的
        // 输出对进程生命周期是稳定的（OS / arch 不变，包管理器探测结果
        // 做 module 级缓存）—— 无需动态重算，也就不需要 async 化。
        let description = tool.description;
        if (ctx.hooks?.resolveDescription) {
            try {
                description = ctx.hooks.resolveDescription(
                    tool.name,
                    tool.description,
                );
            } catch (error) {
                Logger.warn(
                    `[toolspec] ${ctx.spec.id}/${tool.name} 的 resolveDescription 失败，` +
                    `回退到原描述：${error instanceof Error ? error.message : String(error)
                    }`,
                );
                description = tool.description;
            }
        }

        const def: ToolDefinition<unknown, unknown> = {
            name: tool.name,
            description,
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
                    script_path?: string;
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
                        scriptPath: raw.script_path,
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
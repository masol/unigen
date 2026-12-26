// packages/main/src/libs/coderuntime/tools/shared.ts
//
// 各语言运行工具共享的路径/输出辅助。
//
//   仅在确实拿不到项目上下文时才走“无项目”分支。是否允许“无项目执行”
//   由 tool spec 的 `exec.allowNoProject` 决定（见 tool-factory.ts），
//   本文件所有路径解析函数遵循“有项目走项目、无项目退化 / 抛错”的统一语义。
//
// 【新增：PATH 注入辅助】
//   `findEnvKeyIn` / `prependDirsToPath` —— 上次 PATH 注入失败后新加的
//   公共 primitive（供 `tool-factory` 与 `exec.ts` 两处共用，避免双份
//   真相源）。
//
//   语义：
//     - `findEnvKeyIn`：大小写不敏感查 env key（Windows `Path` vs `PATH`）；
//     - `prependDirsToPath(env, dirs)`：**就地**把 `dirs` prepend 到环境
//       变量的 PATH（按平台分隔符 join）；对「原 PATH 里已有」的目录
//       跳过（避免系统目录被重复前置、搜索顺序漂移）。
//
//   **调用方责任**：`prependDirsToPath` **就地 mutate `env`**。上游要
//   避免污染自己复用的 env 对象时，**必须**先 clone 再传；本文件不做
//   这层保护（保持函数语义纯粹、便于单测与复用）。

import { acquireProject, acquireProjectWithNull } from "$libs/project/acquire.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { isAbsolute, resolve as resolvePath } from "node:path";

/**
 * 解析用户提供的路径为绝对路径。
 *
 * 语义约定：
 * - 绝对路径：原样返回；
 * - 项目已打开（runner 上下文存在）：`prj.getPath(raw)`；
 * - 项目未打开：相对路径退化为基于主进程 cwd 的绝对路径，便于不依赖
 *   项目路径的场景（如测试、只读绝对路径）继续执行。**仅执行期可如此**；
 *   任何"安装 / 写入 / 读取 / 创建 venv"等环境准备，调用方必须改用
 *   `resolveRequiredProjectPath`，避免产物落到主进程 cwd 造成副作用。
 *
 * 该函数**永不抛错**；警告日志会明确提示退化为主进程 cwd。
 */
export function resolveRuntimePath(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return trimmed;
    if (isAbsolute(trimmed)) return trimmed;

    const prj = acquireProjectWithNull();
    if (prj) {
        const resolved = prj.getPath(trimmed);
        Logger.debug(`[CodeRuntime] resolveRuntimePath(project) → ${resolved}`);
        return resolved;
    }

    const abs = resolvePath(trimmed);
    Logger.warn(
        `[CodeRuntime] 未打开项目，相对路径 "${raw}" 已基于主进程 cwd 解析为 "${abs}"。` +
        `执行期可继续；涉及安装 / 写入 / 读取的调用方必须改用 resolveRequiredProjectPath。`,
    );
    return abs;
}

/**
 * 解析**必须依赖项目**的相对路径为绝对路径。
 *
 * 用于环境准备场景（安装依赖、写入文件、创建 venv、读取脚本）：
 * 项目未打开时抛不可处理异常，避免路径落到主进程 cwd 造成意外副作用。
 * 绝对路径不受此约束（调用方明确指示了位置）。
 */
export function resolveRequiredProjectPath(
    raw: string,
    action: string,
): string {
    const trimmed = raw.trim();
    if (!trimmed) {
        throwUnprocessable(`路径参数为空（${action}）。`);
    }
    if (isAbsolute(trimmed)) return trimmed;

    const prj = acquireProjectWithNull();
    if (!prj) {
        throwUnprocessable(
            `无法解析相对路径 "${raw}"（${action}）：当前未打开项目。` +
            `请传入绝对路径，或先打开项目再重试。`,
        );
    }
    return prj.getPath(trimmed);
}

/**
 * 项目根目录（绝对路径）。项目未打开或路径缺失时抛不可处理异常。
 *
 * 供需要**强制项目上下文**的调用方（如显式 `script_path` / 依赖安装）使用；
 * 允许无项目执行内联 code 的调用方请改用 `prepareRunContext`。
 */
export function getRequiredProjectRoot(action: string): string {
    const prj = acquireProjectWithNull();
    if (!prj) {
        throwUnprocessable(
            `当前未打开项目，无法${action}。请先打开或创建项目后再调用。`,
        );
    }
    const root = (prj as { path?: unknown }).path;
    if (typeof root !== "string" || !root) {
        throwUnprocessable(
            `当前项目缺少有效根目录，无法${action}。` +
            `请确认项目已正确初始化。`,
        );
    }
    return root;
}

/**
 * 一次工具执行的运行上下文（判别联合）。
 *
 * 通过 `prepareRunContext` 获取，目的是把"是否需要项目"的判断统一收口：
 * - `isProject === true`  ：cwd 为项目根；可自由使用项目内路径、写依赖
 *                            声明文件、创建 `.venv` / `node_modules` 等；
 * - `isProject === false` ：**只允许纯内联 code 执行**（无 `script_path`、
 *                            无 `dependencies`）；此时**不提供任何 cwd**，
 *                            调用方必须使用 `-c` / `-e` 直接执行内联代码，
 *                            避免任何文件系统副作用（也避免写 os.tmpdir）。
 *
 * 任何需要在文件系统上落地的操作（解析相对路径、写临时文件、创建虚拟
 * 环境、安装依赖）**必须**在 `isProject === false` 时直接抛不可处理异常，
 * 由调用方转换为面向用户 / 模型的清晰错误。
 */
export interface ProjectRunContext {
    cwd: string;
    isProject: true;
}

export interface NoProjectRunContext {
    isProject: false;
}

export type RunContext = ProjectRunContext | NoProjectRunContext;

/**
 * 构造运行上下文。
 *
 * 设计意图：
 *   - 有项目：Agent（`run_node` / `run_python`）走常规项目内执行路径，
 *     语义与改造前完全一致；
 *   - 无项目：`testRuntime` 等"只验证运行时本身能跑内联 code"的场景也能
 *     运行，且**不**创建任何临时目录 / 临时文件 —— 调用方通过 `-c` /
 *     `-e` 直接执行内联代码，cwd 交由 execa 使用主进程 cwd（必然存在，
 *     且我们不主动读写）。
 *
 * 任何需要文件系统的操作由调用方在 `isProject === false` 时显式拒绝。
 */
export function prepareRunContext(action: string): RunContext {
    const project = acquireProject();
    const projectRoot = project.path;
    if (typeof projectRoot === "string" && projectRoot) {
        return { cwd: projectRoot, isProject: true };
    }

    Logger.debug(
        `[CodeRuntime] ${action}：未打开项目，将走内联执行模式（无文件系统 / 依赖）。`,
    );
    return { isProject: false };
}

/**
 * 判断"仅内联 code 执行"场景是否被允许在无项目时运行。
 *
 * 允许：`code` 非空 + `script_path` 为空 + `dependencies` 为空。
 * 其余（读取项目脚本、安装依赖、用项目根写 package.json / .venv）
 * 均需项目上下文。
 */
export function requiresProjectContext(input: {
    scriptPath?: string | undefined;
    dependencies?: readonly string[] | undefined;
}): boolean {
    if (input.scriptPath && input.scriptPath.trim()) return true;
    if (input.dependencies && input.dependencies.length > 0) return true;
    return false;
}

/** 运行输出截断阈值（字符）——避免上送模型时撑爆上下文。 */
const OUTPUT_LIMIT_CHARS = 32_000;

/**
 * 截断运行输出，同时保留头尾并显式标注省略量。
 *
 * 关键考虑：stderr 的 traceback / 异常栈通常位于输出末尾；
 * 仅截到前 N 字符会丢掉排错关键信息。这里保留约 20% 头部 + 80% 尾部：
 * - 头部保留"首行错误码 / 首条结果"；
 * - 尾部保留 traceback 结尾、最后一行错误。
 *
 * 截断标记显式写明 omit 量，让模型知道信息不完整。
 */
export function limitOutput(text: string, maxChars = OUTPUT_LIMIT_CHARS): string {
    if (text.length <= maxChars) return text;

    const omitted = text.length - maxChars;
    const headChars = Math.floor(maxChars * 0.2);
    const tailChars = maxChars - headChars;

    const head = text.slice(0, headChars);
    const tail = text.slice(-tailChars);
    return `${head}\n...（已截断 ${omitted} 个字符，保留首尾）...\n${tail}`;
}

/** 命令 + 参数格式化为审计字符串（仅展示 / 日志用，不做 shell 转义）。 */
export function formatCommand(
    executable: string,
    args: readonly string[],
): string {
    return [executable, ...args]
        .map((s) => (s.includes(" ") ? JSON.stringify(s) : s))
        .join(" ");
}

/** 绝对 / 相对路径规整；空字符串返回空串。 */
export function ensureAbsolutePath(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    if (isAbsolute(trimmed)) return trimmed;
    return resolveRuntimePath(trimmed);
}

// ─────────────────────────────────────────────────────────────
// PATH 注入 helper（`tool-factory` / `exec.ts` 共用）
// ─────────────────────────────────────────────────────────────

/**
 * 查找 `env` 里大小写不敏感的 key（Windows 上 `Path` 与 `PATH` 是同一
 * 变量，判断时大小写归一化；Linux/macOS 大小写敏感，命中即回退）。
 *
 * 语义：
 *   - 精确匹配优先（`hasOwnProperty`）；
 *   - Windows 上大小写不敏感，返回**第一个**匹配的 key（浏览器/子进程
 *     的 env 里 `Path` 是常见形态，而不能一进去就当作 `PATH`）；
 *   - 未命中返回 `undefined`（调用方自行决定是否 create 新 key）。
 */
export function findEnvKeyIn(
    env: NodeJS.ProcessEnv,
    key: string,
): string | undefined {
    if (Object.prototype.hasOwnProperty.call(env, key)) return key;
    if (process.platform !== "win32") return undefined;
    const lower = key.toLowerCase();
    for (const existing of Object.keys(env)) {
        if (existing.toLowerCase() === lower) return existing;
    }
    return undefined;
}

/**
 * 把 `dirs` prepend 到 `env` 的 PATH（**就地 mutate `env`**）。
 *
 * 语义：
 *   - 提前去重：`dirs` 中**已在** `env.PATH` / `process.env.PATH` 里出现
 *     的目录（规范化后比对：去尾分隔符，Windows 下再小写）**跳过**——
 *     避免系统路径、`/usr/bin` 之类被重复前置、搜索顺序漂移；
 *   - 顺序：`dirs` 的顺序保持，`dirs` 之间互相 prepend 也按序保留
 *     （`dirs[0]` 最终在 PATH 最前）；
 *   - 空项 / 空串丢弃；
 *   - 平台分隔符：Windows `;`，其它 `:`；
 *   - 原 key 命中：Windows 大小写不敏感，沿用**已有**的 key（`Path` 不
 *     会被改写为 `PATH` —— 避免 env 里同时出现两份）；
 *  - PATH 基准：先看 `env[existingKey]`，再看 `process.env[existingKey]`；
 *    都没有则为空串（**不**把自己的值当作完整 PATH）。
 *
 * **调用方责任**：本函数就地 mutate `env`。上游**必须**自己 clone
 * 后再调用（`exec.ts`、`tool-factory` 都已在调用点 clone）。
 */
export function prependDirsToPath(
    env: NodeJS.ProcessEnv,
    dirs: readonly string[],
): void {
    if (dirs.length === 0) return;

    const sep = process.platform === "win32" ? ";" : ":";
    const existingKey =
        findEnvKeyIn(env, "PATH") ??
        findEnvKeyIn(process.env, "PATH") ??
        "PATH";
    const base = env[existingKey] ?? process.env[existingKey] ?? "";

    // 规范化比较：去尾分隔符 + Windows 下小写（大小写不敏感）。
    //   注意：不能预习 `sep` 分隔符规范化（路径内部可能有 `\` 或 `/` 混
    //   用，Windows 上是同一目录）。
    const normalize = (s: string): string => {
        const trimmed = s.trim();
        if (!trimmed) return "";
        if (process.platform === "win32") {
            return trimmed.replace(/[\\/]+$/, "").toLowerCase();
        }
        return trimmed.replace(/\/+$/, "");
    };

    const existing = new Set<string>();
    for (const part of base.split(sep)) {
        const n = normalize(part);
        if (n) existing.add(n);
    }

    const prepend: string[] = [];
    for (const dir of dirs) {
        const trimmed = dir.trim();
        if (!trimmed) continue;
        const n = normalize(trimmed);
        if (!n) continue;
        if (existing.has(n)) continue;
        existing.add(n);
        prepend.push(trimmed);
    }

    if (prepend.length === 0) return;

    const parts = [...prepend];
    if (base) parts.push(base);
    env[existingKey] = parts.join(sep);
}
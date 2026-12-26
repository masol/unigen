// packages/main/src/libs/toolspec/programmatic/python.runtime.ts
//
// Python（uv）运行时 hook：
//   - uv 环境变量隔离（buildUvEnv，含中国区镜像）；
//   - `uv python install` 后处理；
//   - 把 uv 路径类 env 同步到 `process.env`（syncUvProcessEnv），
//     让 run_bash / run_node 等「非 uv provider」工具也能找到 uv managed python；
//   - 持久化管理 Python 解释器实际路径（ensureManagedPythonRecorded /
//     .uv-python.json → `process.env.UV_PYTHON`），消除「每次靠 env
//     推导」的 4 层隐式猜测。

import { stableConfig } from "$libs/store/stable.js";
import {
    codeRuntimeDir,
    codeRuntimePythonInterpretersDir,
    codeRuntimeUvCacheDir,
} from "$libs/utils/sys/dir.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { PostExtractContext } from "../../coderuntime/types.js";
import type { ToolSpec } from "../types.js";
import {
    PYPI_INDEX,
    PYTHON_BUILD_STANDALONE_MIRROR,
    PYTHON_DEFAULT_VERSION,
} from "./python.js";

function firstNonEmpty(list: readonly string[]): string | undefined {
    return list.map((s) => s.trim()).find(Boolean);
}

/**
 * uv 的路径类环境变量（全部指向应用数据目录，不污染用户 home）。
 *
 * 目录布局（以 Linux 为例，实际位置 `<userData>/runtime/code/python/`）：
 *
 *   <runtime>/code/python/
 *     ├── uv                    ← 归档解压后 uv 二进制本体
 *     ├── uvx                   ← uv 自带 tool runner
 *     ├── cache/                ← UV_CACHE_DIR
 *     └── interpreters/         ← UV_PYTHON_INSTALL_DIR（managed CPython）
 *           ├── cpython-3.15.2-linux-x86_64-gnu/   ← 具体版本
 *           └── cpython-3.15-linux-x86_64-gnu      ← 版本别名 symlink
 *
 * 为什么 `UV_PYTHON_BIN_DIR` 要设为 `codeRuntimeDir("python")`（uv 二进制所在），
 * 而不是 `codeRuntimeDir("python","bin")`：
 *
 *   1. **`<runtime>/code/python/bin` 这个目录从来不存在** —— 我们从 archive
 *      手工解压 uv，没走 `uv self install`，历史代码里 `UV_INSTALL_DIR =
 *      <..>/python/bin` 是笔误/残留（实测 `ls <runtime>/code/python/` 只有
 *      `cache/ interpreters/ uv uvx`）。把一个不存在的目录设成
 *      `UV_PYTHON_BIN_DIR` 完全靠 uv 会不会自动 mkdir —— **不可接受的
 *      脆弱性**；
 *   2. 指向 `codeRuntimeDir("python")` 时，shim 与 `uv` / `uvx` 同目录：
 *        · 目录**一定存在**（uv 就在那里）；
 *        · `getReadyBinDirs()` 已经返回它（来自 `dirname(executablePath)`
 *          即 `<runtime>/code/python/uv → <runtime>/code/python`）→ 不需要
 *          额外加任何 PATH 条目；
 *        · shim 文件名 `python` / `python3` / `python3.15` 与 `uv` / `uvx`
 *          **没有同名冲突**。
 *
 *   - `UV_INSTALL_DIR`         ：uv self-installer 落点（我们不使用；值仅
 *                                作为语义对齐，指向 uv 二进制实际所在）。
 *
 *   - `UV_PYTHON_BIN_DIR`      ：`uv python install` 写出的 python **shim**
 *                                （`python` / `python3` / `python3.15` 等）目录。
 *
 *   - `UV_PYTHON_INSTALL_DIR`  ：managed CPython 落点。uv 依据它扫描 managed
 *                                列表，`uv run` 找不到时会 fallback 到系统 python。
 *
 *   - `UV_CACHE_DIR`           ：uv 缓存。
 */
function computeUvPaths(): {
    installDir: string;
    pythonBinDir: string;
    pythonInstallDir: string;
    cacheDir: string;
} {
    const pythonDir = codeRuntimeDir("python");
    return {
        installDir: pythonDir,
        pythonBinDir: pythonDir,
        pythonInstallDir: codeRuntimePythonInterpretersDir(),
        cacheDir: codeRuntimeUvCacheDir(),
    };
}

/**
 * 把 uv 的路径类环境变量同步到 `process.env`。
 *
 * 目的：让**所有**子进程（不只 `envProvider: "uv"` 的 `run_python`）都能
 * 读到这套路径。
 *
 * 为什么需要：
 *   - `run_python` 通过 `buildUvEnv()` 拿 `UV_PYTHON_INSTALL_DIR`，能定位
 *     managed python；
 *   - `run_bash` / `run_node` 的 `envProvider` 是 `"none"`，`exec.env` 里
 *     也没这些 key，一旦执行 `uv run` 就会 fallback 到
 *     `~/.local/share/uv/python`（默认）→ **找不到**我们在应用目录里装的
 *     managed python → 改用系统 python；
 *   - execa 默认 `extendEnv: true` → 子进程自动继承 `process.env`；把
 *     这套路径同步到 `process.env` 即可覆盖「从 shell 直接跑 uv」的场景。
 */
export function syncUvProcessEnv(): void {
    const paths = computeUvPaths();
    process.env.UV_INSTALL_DIR = paths.installDir;
    process.env.UV_PYTHON_BIN_DIR = paths.pythonBinDir;
    process.env.UV_PYTHON_INSTALL_DIR = paths.pythonInstallDir;
    process.env.UV_CACHE_DIR = paths.cacheDir;
    // 只在未设置时补 `python-preference=managed`（默认值）：防用户全局
    // `~/.config/uv/uv.toml` 的 `python-preference = "system"` 把 uv
    // 导向系统 python；用户 shell / input.env 显式设值则尊重。
    if (!process.env.UV_PYTHON_PREFERENCE?.trim()) {
        process.env.UV_PYTHON_PREFERENCE = "managed";
    }
}

/**
 * uv 执行环境（所有 uv 调用统一走这里）。
 *
 * 全部 UV_* 环境变量指向应用数据目录，不污染用户 home。
 *
 * 中国区镜像（与 `packages/manager/impl.ts#uvEnv` 语义对齐）：
 *   - **用户显式设置优先**，只在缺失时注入国内镜像；
 *   - 早期实现是**无条件覆盖**（`env.UV_PYTHON_INSTALL_MIRROR = mirror`），
 *     若用户已在 shell / `input.env` 里设了企业内网镜像会被静默改掉 ——
 *     与 impl.ts 的约定漂移，本次统一。
 */
export function buildUvEnv(
    overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    const paths = computeUvPaths();

    env.UV_INSTALL_DIR = paths.installDir;
    env.UV_PYTHON_BIN_DIR = paths.pythonBinDir;
    env.UV_PYTHON_INSTALL_DIR = paths.pythonInstallDir;
    env.UV_CACHE_DIR = paths.cacheDir;

    // 只在未设置时补 `managed`（见 syncUvProcessEnv 里相同理由）。
    if (!env.UV_PYTHON_PREFERENCE?.trim()) {
        env.UV_PYTHON_PREFERENCE = "managed";
    }

    if (stableConfig().get("isChina")) {
        if (!env.UV_PYTHON_INSTALL_MIRROR?.trim()) {
            const mirror = firstNonEmpty(PYTHON_BUILD_STANDALONE_MIRROR.china);
            if (mirror) env.UV_PYTHON_INSTALL_MIRROR = mirror;
        }
        if (!env.UV_DEFAULT_INDEX?.trim() && !env.UV_INDEX_URL?.trim()) {
            const index = firstNonEmpty(PYPI_INDEX.china);
            if (index) {
                env.UV_DEFAULT_INDEX = index;
                env.UV_INDEX_URL = index;
            }
        }
    }

    if (overrides) {
        for (const [k, v] of Object.entries(overrides)) env[k] = v;
    }
    return env;
}

// ── 持久化管理 Python 解释器实际路径 ────────────────────────────
//
// 为什么需要持久化：之前所有路径决策都依赖 env 推导（`UV_PYTHON_INSTALL_DIR`
// → uv 扫描 → uv 挑版本 → uv 启动），期间 4 层都可能在用户环境下被干扰
// （`~/.config/uv/uv.toml` / `python-preference` / `--no-project` 交互 /
// `VIRTUAL_ENV` 残留 / 未来 uv 命名规则变化）。一旦某个环节漂移，症状就是
// "uv 装完毕后就找不到自己安装的那个 python，用系统 python"。
//
// 持久化方案：**一次性记录 `uv python find <version>` 输出的绝对路径**，
// 之后通过 `UV_PYTHON=<abs>` 环境变量传给 uv —— 一条绝对路径直接跳过所有
// "选哪个 python" 的推理。
//
// 为什么用 `uv python find` 而不是自己 `readdir(interpreters)`：
//   - `uv python find` 是 uv 官方「查路径」命令，尊重所有当前 env / 配置；
//   - 不依赖 uv 的目录命名规则（`cpython-3.15.2-linux-x86_64-gnu` 这种
//     命名可能随 uv 版本演化）；
//   - 不用自己实现"哪个目录是最新"的逻辑。
//
// 文件位置：`<runtime>/code/python/.uv-python.json`。
//   - `<runtime>/code/python/` 与 `uv`、`uvx`、`cache/`、`interpreters/` 同目录
//     （语义内聚）；
//   - `uninstallEngine('python')` 用 `fs.rm(codeRuntimeDir("python"))` → 自动删；
//   - 不动 `codeRuntimeStatus` schema（避免摊开 `types/appconfig.ts` /
//     `manager/types.ts` / `manager/status.ts` 等改动）。

/**
 * 持久化记录 schema。
 *
 * `version` 用于未来 `PYTHON_DEFAULT_VERSION` 升级时触发重探：
 * 版本变 → 记录失效 → 重新 `uv python find <newVersion>`。
 */
interface PythonPathRecord {
    version: string;
    executablePath: string;
    recordedAt: number;
}

/**
 * 持久化文件：`<runtime>/code/python/.uv-python.json`。
 */
function pythonPathRecordFile(): string {
    return join(codeRuntimeDir("python"), ".uv-python.json");
}

function isPythonPathRecord(v: unknown): v is PythonPathRecord {
    if (!v || typeof v !== "object" || Array.isArray(v)) return false;
    const r = v as Record<string, unknown>;
    return (
        typeof r.version === "string" &&
        r.version.length > 0 &&
        typeof r.executablePath === "string" &&
        r.executablePath.length > 0 &&
        typeof r.recordedAt === "number" &&
        Number.isFinite(r.recordedAt)
    );
}

/**
 * 读持久化记录；无效 / 损坏 / 路径不存在 → `null`。
 *
 * **安全容错重点**：三条"文件不完整"路径：
 *   1. 文件不存在（ENOENT）→ 静默返回 null（正常首次）;
 *   2. 文件存在但 JSON 坏 / schema 无效 → warn + null；
 *   3. 文件有效但 `executablePath` 已不存在（`uv python uninstall` /
 *      手工清）→ warn + null。
 *
 * 所有 null 路径都让上游走 `uv python find` 重探（"退一步再猜"）——
 * 这与"旧环境兼容"是同一个语义。
 */
async function readPersistentPythonPath(): Promise<PythonPathRecord | null> {
    const file = pythonPathRecordFile();
    let raw: string;
    try {
        raw = await fs.readFile(file, "utf8");
    } catch (error) {
        // ENOENT 是首次安装的正常态，不 warn；其余（EACCES 等）打条日志。
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            Logger.warn(
                `[toolspec:python] 读取持久化文件失败（忽略）：` +
                `${error instanceof Error ? error.message : String(error)}`,
            );
        }
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        Logger.warn(`[toolspec:python] 持久化文件 JSON 损坏：${file}`);
        return null;
    }
    if (!isPythonPathRecord(parsed)) {
        Logger.warn(
            `[toolspec:python] 持久化文件字段无效：${file}（已忽略）`,
        );
        return null;
    }
    try {
        await fs.access(parsed.executablePath);
    } catch {
        Logger.warn(
            `[toolspec:python] 持久化的 python 路径已失效：` +
            `${parsed.executablePath}`,
        );
        return null;
    }
    return parsed;
}

/**
 * 原子写持久化记录（tmp + rename）。
 * 写入失败不抛——上游只需知道"没用上持久化"，因果由 warn 日志承担。
 */
async function writePersistentPythonPath(
    record: PythonPathRecord,
): Promise<void> {
    const file = pythonPathRecordFile();
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
        await fs.mkdir(codeRuntimeDir("python"), { recursive: true });
        await fs.writeFile(tmp, JSON.stringify(record, null, 2), "utf8");
        await fs.rename(tmp, file);
        Logger.log(
            `[toolspec:python] 已持久化 managed Python 路径：` +
            `${record.executablePath}`,
        );
    } catch (error) {
        Logger.warn(
            `[toolspec:python] 写持久化文件失败：${error instanceof Error ? error.message : String(error)
            }`,
        );
        await fs.unlink(tmp).catch(() => undefined);
    }
}

/**
 * 通过 `uv python find <version>` 探测实际可执行文件路径。
 *
 * 传入 `env` 应为 `buildUvEnv()`（含 `UV_PYTHON_INSTALL_DIR` 等）——
 * `uv python find` 会读这些 env 决定去哪个 `interpreters/` 找。
 *
 * 失败返回 `null`（不抛错，让调用方决定是否继续写）。
 */
async function resolveManagedPython(
    uvExecutablePath: string,
    version: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
): Promise<string | null> {
    try {
        const result = await execa(
            uvExecutablePath,
            ["python", "find", version],
            {
                reject: false,
                windowsHide: true,
                stdin: "ignore",
                timeout: 15_000,
                env,
                ...(signal ? { cancelSignal: signal } : {}),
            },
        );
        if (result.exitCode !== 0) {
            Logger.warn(
                `[toolspec:python] uv python find ${version} 失败（exit=${result.exitCode}）：` +
                `${(result.stderr || result.stdout || "未知错误").trim()}`,
            );
            return null;
        }
        // Windows 上 uv 的 stdout 可能带 BOM；剥掉再当路径用。
        const path = result.stdout.trim().replace(/^\uFEFF/, "");
        if (!path) {
            Logger.warn(
                `[toolspec:python] uv python find ${version} 输出为空。`,
            );
            return null;
        }
        try {
            await fs.access(path);
        } catch {
            Logger.warn(
                `[toolspec:python] uv python find ${version} 返回路径不存在：${path}`,
            );
            return null;
        }
        return path;
    } catch (error) {
        Logger.warn(
            `[toolspec:python] uv python find ${version} 异常：${error instanceof Error ? error.message : String(error)
            }`,
        );
        return null;
    }
}

/**
 * 标记 `process.env.UV_PYTHON` 是否由我们设置过（及其值）。
 *
 * 语义：
 *   - `weSetUvPython === true` 且 `process.env.UV_PYTHON === ourUvPythonValue`
 *     → 我们自己设的，**允许**覆盖 / 清理；
 *   - 否则（用户 shell / input.env 设的其它值）→ **尊重用户，不动**。
 */
let weSetUvPython = false;
let ourUvPythonValue: string | undefined;

/**
 * 在**尊重用户显式意图**的前提下，把 `process.env.UV_PYTHON` 指向给定路径。
 *
 * - 空 → 设；
 * - 当前值是我们自己设的（`weSetUvPython && current === ourUvPythonValue`）→
 *   允许覆（**uninstall → reinstall 场景的关键**：重装后 `persisted` 里已经
 *   是新路径，但 `process.env.UV_PYTHON` 还残留旧路径——旧代码
 *   `if (!process.env.UV_PYTHON?.trim())` 会因为"非空 → 跳过"而让旧值继续
 *   生效 → `uv run` 报 python not found）；
 * - 当前值不是我们设的（用户手动 / shell / input.env 设的）→ **不动**。
 */
function setUvPythonIfOurs(executablePath: string): void {
    const current = process.env.UV_PYTHON?.trim();
    if (current) {
        const isOurs =
            weSetUvPython && current === ourUvPythonValue;
        if (!isOurs) return;
    }
    process.env.UV_PYTHON = executablePath;
    weSetUvPython = true;
    ourUvPythonValue = executablePath;
}

/**
 * 若 `process.env.UV_PYTHON` 仍是**我们设的**那个值 → 清掉它。
 *
 * 用于「探测失败」：目标 python 已不存在 → 清零 `UV_PYTHON` 让 uv 退回
 * `UV_PYTHON_INSTALL_DIR` 扫描（"以前的猜"）。
 *
 * 用户手动改过的（current !== ourUvPythonValue）**不动**。
 */
function clearUvPythonIfOurs(): void {
    if (
        !weSetUvPython ||
        ourUvPythonValue === undefined ||
        process.env.UV_PYTHON !== ourUvPythonValue
    ) {
        return;
    }
    // ⚠️ 先存值再 clear —— 否则下面日志里打印的是 `undefined`（早一轮的
    //    实现踩过这个坑）。
    const previous = ourUvPythonValue;
    delete process.env.UV_PYTHON;
    weSetUvPython = false;
    ourUvPythonValue = undefined;
    Logger.warn(
        `[toolspec:python] 已清除失效的 process.env.UV_PYTHON（原值：` +
        `${previous}）。`,
    );
}

/**
 * 确保 `process.env.UV_PYTHON` 指向 uv 管理的 Python 实际路径。
 *
 * 流程：
 *   1. 读持久化记录：version 匹配 + 路径存在 → 命中 → `setUvPythonIfOurs`
 *      → 复用（跳过探测）；
 *   2. 否则 `uv python find <version>` 现场探测：
 *        · 成功 → 写持久化 → `setUvPythonIfOurs(found)`；
 *        · 失败 → `clearUvPythonIfOurs()`（若还握着我们的旧值）→ 让 uv
 *          退回 `UV_PYTHON_INSTALL_DIR` 扫描（"以前的猜"）；
 *
 * 幂等：
 *   - 持久化命中路径 → 只读 1 次文件 + `fs.access`（无 spawn uv）；
 *   - 与 `getReadyBinDirs` 的 5 秒 TTL 缓存协同 → 每 5 秒最多触发一次，
 *     且这次也是纯读盘（快）。
 *
 * `version` 缺省 `PYTHON_DEFAULT_VERSION`。
 *   ⚠️ 若未来 spec 的 `install.postExtractParams.pythonVersion` 与
 *   `PYTHON_DEFAULT_VERSION` **不一致**，调用点必须显式传 `options.version`
 *   —— 否则持久化的 `version` 字段会与当前 spec 想要的不一致，会引发
 *   "升级后拿不到新版"的微妙 bug。`pythonApplyPostExtract` 已正确传了；
 *   `getReadyBinDirs` 处走缺省（**现状两者同源**）。
 */
export async function ensureManagedPythonRecorded(
    uvExecutablePath: string,
    options?: { version?: string; signal?: AbortSignal },
): Promise<void> {
    const version = options?.version ?? PYTHON_DEFAULT_VERSION;
    const signal = options?.signal;

    // 1. 持久化命中（version 匹配 + 路径存在）
    const persisted = await readPersistentPythonPath();
    if (persisted && persisted.version === version) {
        setUvPythonIfOurs(persisted.executablePath);
        return;
    }

    // 2. 现场探测
    const env = buildUvEnv();
    const found = await resolveManagedPython(
        uvExecutablePath,
        version,
        env,
        signal,
    );
    if (!found) {
        Logger.warn(
            `[toolspec:python] 未能定位 uv managed Python ${version}；` +
            `UV_PYTHON 交由 uv 默认选择逻辑（UV_PYTHON_INSTALL_DIR 扫描）。`,
        );
        clearUvPythonIfOurs();
        return;
    }

    await writePersistentPythonPath({
        version,
        executablePath: found,
        recordedAt: Date.now(),
    });
    setUvPythonIfOurs(found);
}

export async function pythonApplyPostExtract(
    spec: ToolSpec,
    ctx: PostExtractContext,
): Promise<void> {
    const version =
        (spec.install.postExtractParams?.pythonVersion as string | undefined) ??
        PYTHON_DEFAULT_VERSION;

    Logger.log(`[toolspec:python] 通过 uv 安装 Python ${version}...`);
    await execa(ctx.executablePath, ["python", "install", version], {
        reject: true,
        windowsHide: true,
        env: buildUvEnv(),
        timeout: 15 * 60 * 1000,
        cancelSignal: ctx.signal,
    });

    // 安装后立即探测 + 持久化实际路径。
    // 必须在此处做（而不是只在 `getReadyBinDirs` 里兜底）：这里刚装完，
    // 状态最确定；且这一步成功后，`ensureEngine` 完成的下一瞬——用户
    // 可立即调 `run_python` 或 `run_bash`——`UV_PYTHON` 已经在
    // `process.env` 里，无需再走现场探测。
    await ensureManagedPythonRecorded(ctx.executablePath, {
        version,
        signal: ctx.signal,
    });
}

export { PYTHON_DEFAULT_VERSION };

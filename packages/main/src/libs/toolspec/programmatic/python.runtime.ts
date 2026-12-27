// packages/main/src/libs/toolspec/programmatic/python.runtime.ts
//
// Python（uv）运行时 hook：
//   - uv 环境变量隔离（buildUvEnv，含中国区镜像）；
//   - `uv python install` 后处理 → **唯一**的"记录 managed Python 路径"时机；
//   - 把 uv 路径类 env 同步到 `process.env`（syncUvProcessEnv），
//     让 run_bash / run_node 等「非 uv provider」工具也能找到 uv managed python；
//   - 持久化管理 Python 解释器实际路径（.uv-python.json → `process.env.UV_PYTHON`）；
//   - `syncUvProcessEnv` 本轮新增 `UV_TOOL_BIN_DIR` / `UV_TOOL_DIR`（与
//     impl.ts#uvEnv 对齐——让用户脚本 `uv tool install` 落点一致）+ isChina 镜像
//     + 显式 mkdir `_toolBin` / `_toolStore` 目录（防某些 uv 版本首次
//     `uv tool install` 需预建目录）。

import { stableConfig } from "$libs/store/stable.js";
import {
    codeRuntimeDir,
    codeRuntimePackageRoot,
    codeRuntimePythonInterpretersDir,
    codeRuntimeUvCacheDir,
} from "$libs/utils/sys/dir.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import { randomBytes } from "node:crypto";
import { promises as fs, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve as resolvePath } from "node:path";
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

// ── uv 路径类 env ──────────────────────────────────────────────

/**
 * uv 的路径类环境变量（全部指向应用数据目录，不污染用户 home）。
 *
 * 目录布局（以 Linux 为例，实际位置 `<userData>/runtime/code/python/`）：
 *
 *   <runtime>/code/python/
 *     ├── uv                    ← 归档解压后 uv 二进制本体
 *     ├── uvx                   ← uv 自带 tool runner
 *     ├── cache/                ← UV_CACHE_DIR
 *     ├── interpreters/         ← UV_PYTHON_INSTALL_DIR（managed CPython）
 *     │     ├── cpython-3.15.2-linux-x86_64-gnu/   ← 具体版本
 *     │     └── cpython-3.15-linux-x86_64-gnu      ← 版本别名 symlink
 *     ├── python / python3 / python3.15            ← uv 写的 shim（UV_PYTHON_BIN_DIR）
 *     └── .uv-python.json       ← 持久化记录（见下方 pythonPathRecordFile）
 *
 * uv tool install 的两个目标目录（不在此目录，而是 `$packages/uv/`）：
 *   - `<runtime>/code/packages/uv/bin/`   ← UV_TOOL_BIN_DIR（shim）
 *   - `<runtime>/code/packages/uv/tools/` ← UV_TOOL_DIR（包本体 / 元数据）
 *
 * 为什么 `UV_PYTHON_BIN_DIR` 要设为 `codeRuntimeDir("python")`（uv 二进制所在），
 * 而不是 `codeRuntimeDir("python","bin")`：
 *   - `<runtime>/code/python/bin` **从来不存在**（我们从 archive 手工解压 uv，
 *     没走 `uv self install` —— 实测 `ls` 只有 `cache/ interpreters/ uv uvx`）；
 *   - `codeRuntimeDir("python")` **一定存在**（uv/uvx 就在那）且**已在 PATH**里
 *     （来自 `dirname(executablePath)`）→ 不需要额外条目；
 *   - shim 文件名 `python`/`python3`/`python3.15` 与 `uv`/`uvx` 无冲突。
 */
function computeUvPaths(): {
    installDir: string;
    pythonBinDir: string;
    pythonInstallDir: string;
    cacheDir: string;
    toolBinDir: string;
    toolDir: string;
} {
    const pythonDir = codeRuntimeDir("python");
    return {
        installDir: pythonDir,
        pythonBinDir: pythonDir,
        pythonInstallDir: codeRuntimePythonInterpretersDir(),
        cacheDir: codeRuntimeUvCacheDir(),
        toolBinDir: codeRuntimePackageRoot("uv", "bin"),
        toolDir: codeRuntimePackageRoot("uv", "tools"),
    };
}

/**
 * 把 uv 的路径类环境变量同步到 `process.env`（幂等）。
 *
 * 目的：让**所有**子进程都能读到这套路径。
 *   - `run_python` 通过 `buildUvEnv()` 拿了 `UV_PYTHON_INSTALL_DIR` → OK；
 *   - `run_bash` / `run_node` 的 `envProvider` 是 `"none"`，`exec.env` 也没这些 key，
 *     靠 execa 的 `extendEnv: true` 从 `process.env` 继承 → 若 process.env
 *     没这些 → `uv run` 会 fallback 到 `~/.local/share/uv/python`（默认）找不到
 *     我们装的 managed python → 用系统 python。
 *
 * 本轮新增（与 `impl.ts#uvEnv` 对齐，避免"两条 uv 用户路径"）：
 *   - `UV_TOOL_BIN_DIR` / `UV_TOOL_DIR`：用户脚本 `uv tool install <pkg>`
 *     （在 `run_bash` / `run_node` 里）的落点与 `impl.ts` 装的一致 ——
 *     一起落到 `<runtime>/code/packages/uv/{bin,tools}`，不落 `~/.local/bin`；
 *   - **isChina 镜像**：用户脚本 `uv pip install` / `uv tool install` 也走
 *     国内源（与 `buildUvEnv` 语义对齐：只在用户进程**未显式设**时注入）；
 *   - **显式 mkdir**：用户脚本第一次 `uv tool install` 时若 tool 目录不存在，
 *     某些 uv 版本需要预建（与 npm prefix 同理）；显式 mkdir 更稳。
 *     TTL 5s 下最多 1 次 / 5s，代价可忽略。
 */
export function syncUvProcessEnv(): void {
    const paths = computeUvPaths();

    // ── 目录 ensure（幂等，安全） ──
    //
    // 为什么需要：用户从 bash 里跑 `uv tool install <pkg>`（不经 impl.ts）
    // 时，UV_TOOL_BIN_DIR / UV_TOOL_DIR 可能还不存在。有些 uv 版本会自动
    // mkdir、有些需要预建 —— 显式 mkdir 消除版本差异。
    // mkdir 失败不抛错（env 同步仍要做）。
    try {
        mkdirSync(paths.toolBinDir, { recursive: true });
        mkdirSync(paths.toolDir, { recursive: true });
    } catch (error) {
        Logger.warn(
            `[toolspec:python] ensure uv tool 目录失败：` +
            `bin=${paths.toolBinDir}, tools=${paths.toolDir}：` +
            `${error instanceof Error ? error.message : String(error)}；` +
            `用户 uv tool install 可能因目录缺失而失败。`,
        );
    }

    process.env.UV_INSTALL_DIR = paths.installDir;
    process.env.UV_PYTHON_BIN_DIR = paths.pythonBinDir;
    process.env.UV_PYTHON_INSTALL_DIR = paths.pythonInstallDir;
    process.env.UV_CACHE_DIR = paths.cacheDir;
    process.env.UV_TOOL_BIN_DIR = paths.toolBinDir;
    process.env.UV_TOOL_DIR = paths.toolDir;
    if (!process.env.UV_PYTHON_PREFERENCE?.trim()) {
        process.env.UV_PYTHON_PREFERENCE = "managed";
    }

    // isChina 镜像（与 buildUvEnv 一致：用户显式优先，其余注入）。
    if (stableConfig().get("isChina")) {
        if (!process.env.UV_PYTHON_INSTALL_MIRROR?.trim()) {
            const mirror = firstNonEmpty(PYTHON_BUILD_STANDALONE_MIRROR.china);
            if (mirror) process.env.UV_PYTHON_INSTALL_MIRROR = mirror;
        }
        if (
            !process.env.UV_DEFAULT_INDEX?.trim() &&
            !process.env.UV_INDEX_URL?.trim()
        ) {
            const index = firstNonEmpty(PYPI_INDEX.china);
            if (index) {
                process.env.UV_DEFAULT_INDEX = index;
                process.env.UV_INDEX_URL = index;
            }
        }
    }
}

/**
 * uv 执行环境（所有正常 uv 调用统一走这里）。
 *
 * 中国区镜像（与 `packages/manager/impl.ts#uvEnv` 语义对齐）：
 *   - **用户显式设置优先**，只在缺失时注入国内镜像（上一版里"无条件覆盖"
 *     的写法与 impl.ts 语义漂移，已修）。
 *
 * 本轮新增 `UV_TOOL_BIN_DIR` / `UV_TOOL_DIR` —— 与 `impl.ts#uvEnv` 对齐，
 * `run_python` 里的 `uv tool install` 落到 `<runtime>/code/packages/uv/`
 * （而不是 uv 默认的 `~/.local/bin`），避免用户 home 污染。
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
    env.UV_TOOL_BIN_DIR = paths.toolBinDir;
    env.UV_TOOL_DIR = paths.toolDir;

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

// ── 纯文本路径判：在 dir 之下？ ────────────────────────────────────
//
// 用于「拒绝任何不在 interpreters/ 之下的持久化路径」——即上一版把
// `/home/masol/projects/unigen/.venv/bin/python` 写进持久化的污染源。
//
// 语义：`relative(dir, target)` 不以 `..` 开头 且非跨盘绝对路径。
// 注意不能用 `rel.startsWith("..")`（会把 `..foo` 这种合法目录误拒），
// 必须切第一段比较。

function isUnder(dir: string, target: string): boolean {
    const rel = relative(resolvePath(dir), resolvePath(target));
    if (rel === "") return true;
    if (isAbsolute(rel)) return false;
    return rel.split(/[\\/]/)[0] !== "..";
}

// ── 持久化管理 Python 解释器实际路径 ────────────────────────────
//
// ── 设计约束（**本轮修正**）──
//
// 用户复盘：上一版在**运行期**（`getReadyBinDirs` → `ensureManagedPythonRecorded`）
// 也会「探测 + 写持久化」。当时的错误行为：
//
//   1. `uv python find 3.15.2` **没设 cwd** → 当主进程 cwd = 用户项目目录
//      （`~/projects/unigen`）时，uv 扫描到 `~/projects/unigen/.venv` → 把**项目
//      级**虚拟环境的 python 返回（`/home/.../projects/unigen/.venv/bin/python`）；
//   2. 于是把项目 venv 的 python 写进持久化 → **固化了错误**；
//   3. 下次 5 秒 TTL 过期重算，读到错记录 → 再写错 → **无法恢复**。
//
// 正确原则（用户明确）：**只在安装时记录**。其它时间——**哪怕文件不存在**——
// 也只读不写，让 uv 走 `UV_PYTHON_INSTALL_DIR` 扫描（"以前的猜"）。
//
// 修正后：
//   - `recordManagedPythonPath`（**只** `pythonApplyPostExtract` 调）：
//       probe（**隔离 env + cwd=tmpdir**）→ write 文件 → set UV_PYTHON。
//   - `applyPersistedPythonPath`（**每次** `getReadyBinDirs` 调）：
//       只读 → 命中则 set UV_PYTHON；miss/invalid 则 clear UV_PYTHON → 走 fallback。
//       **不 probe、不写**。
//   - 读/写都过 `isUnder(interpreters/)` 门禁：**绝不**接受 base 外的路径。
//   - `probePersistentPythonPath` 返回判别联合（missing / invalid / ok），invalid 时**删除**
//     垃圾文件（上一版留下的 `.venv/bin/python` 一读就会被 invalid → 删 → 自动自愈）。
//
// ── 文件位置 ──
//   `<runtime>/code/python/.uv-python.json`
//   - 与 `uv`、`uvx`、`cache/`、`interpreters/` 同目录（语义内聚）；
//   - `uninstallEngine('python')` 用 `fs.rm(codeRuntimeDir("python"))` → 自动删；
//   - 不动 `codeRuntimeStatus` schema。

interface PythonPathRecord {
    version: string;
    executablePath: string;
    recordedAt: number;
}

/** 持久化文件：`<runtime>/code/python/.uv-python.json`。 */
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
 * 读持久化记录的判别联合。
 *
 * 为什么用判别联合（而不是 `null`）：调用方需要区分
 *   - `missing`  → 文件本来就不存在（首次 / 卸载后 / 用户手删） → **只** clear UV_PYTHON，不写不怨；
 *   - `invalid`  → 文件在但**是垃圾**（JSON 坏 / schema 错 / 路径失效 / **base 外**）→
 *                  **删除**它（否则每次 getReadyBinDirs 都重复读到同一份垃圾 + warn 刷屏） → clear。
 *   - `ok`       → 有效 → 用。
 *
 * 所有 non-ok 路径都把 `process.env.UV_PYTHON` 清掉（若仍是我们设的）→ 让
 * uv 走 `UV_PYTHON_INSTALL_DIR` 扫描（"以前的猜"）。
 */
type PythonPathProbe =
    | { kind: "missing" }
    | { kind: "invalid"; reason: string }
    | { kind: "ok"; record: PythonPathRecord };

async function probePersistentPythonPath(): Promise<PythonPathProbe> {
    const file = pythonPathRecordFile();
    let raw: string;
    try {
        raw = await fs.readFile(file, "utf8");
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return { kind: "missing" };
        return {
            kind: "invalid",
            reason:
                `读取失败（${code ?? "unknown"}）：` +
                `${error instanceof Error ? error.message : String(error)}`,
        };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { kind: "invalid", reason: "JSON 损坏" };
    }
    if (!isPythonPathRecord(parsed)) {
        return { kind: "invalid", reason: "schema 不符" };
    }

    // ⚠️ **关键门禁**：必须落在 `interpreters/` 之下。
    //   上一版的 bug 就是把 `~/projects/unigen/.venv/bin/python` 写进了持久化
    //   —— 这里**必须**拒绝（否则每次 getReadyBinDirs 都踩）。
    if (!isUnder(codeRuntimePythonInterpretersDir(), parsed.executablePath)) {
        return {
            kind: "invalid",
            reason:
                `路径不在 interpreters/ 之下：${parsed.executablePath} ` +
                `（expected under ${codeRuntimePythonInterpretersDir()}）`,
        };
    }

    try {
        await fs.access(parsed.executablePath);
    } catch {
        // ⚠️ 这里**不能**在模板字符串里嵌套反引号（如 "`uv python uninstall`"）
        // —— 会提前闭合外层模板字符串，让后面的分词成为代码表达式。
        //    保持纯文本描述即可。
        return {
            kind: "invalid",
            reason:
                `路径已失效（可能被 uv python uninstall 或手工清除）：` +
                `${parsed.executablePath}`,
        };
    }

    return { kind: "ok", record: parsed };
}

/**
 * 原子写持久化记录（tmp + rename）。
 *
 * tmp 名**必须**唯一：上一版用 `Date.now()` 做后缀，同毫秒并发（多个
 * `getReadyBinDirs` 同时进）会撞同一个 tmp → 只有第 1 个 rename 成功，其余
 * 5 个报 `ENOENT`（用户日志里贴的 6 条）。加 `randomBytes(4)`。
 *
 * 写前再过一次 base 门禁（source 防御）：**绝不**把 `interpreters/` 之外的
 * 路径写盘。
 */
async function writePersistentPythonPath(
    record: PythonPathRecord,
): Promise<void> {
    if (!isUnder(codeRuntimePythonInterpretersDir(), record.executablePath)) {
        Logger.error(
            `[toolspec:python] 拒绝持久化 interpreters/ 之外的路径：` +
            `${record.executablePath}`,
        );
        return;
    }

    const file = pythonPathRecordFile();
    const tmp =
        `${file}.${process.pid}.${Date.now()}.` +
        `${randomBytes(4).toString("hex")}.tmp`;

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
            `[toolspec:python] 写持久化文件失败：` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        await fs.unlink(tmp).catch(() => undefined);
    }
}

/**
 * 删除无效持久化文件（`probePersistentPythonPath` 返回 `invalid` 时调）。
 * 幂等：ENOENT 静默（别人已删）。
 */
async function deletePersistentPythonPathFile(): Promise<void> {
    const file = pythonPathRecordFile();
    try {
        await fs.unlink(file);
        Logger.log(`[toolspec:python] 已删除无效的持久化文件：${file}`);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        Logger.warn(
            `[toolspec:python] 删除持久化文件失败：` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/**
 * 通过 `uv python find <version>` 探测实际可执行文件路径。
 *
 * ── **必须**隔离环境（本次核心修复） ─────────────────────────
 *
 * `uv python find` 的解析顺序（uv 文档）：
 *   1. `--python` / `UV_PYTHON`
 *   2. 激活的 virtualenv（`VIRTUAL_ENV` / `CONDA_PREFIX`）
 *   3. **当前目录找 `pyproject.toml` / `.venv`**  ← 上一版的坑
 *   4. 其它
 *
 * 上一版没指定 cwd → 主进程 cwd = `~/projects/unigen` 时，uv 直接把
 * `~/projects/unigen/.venv/bin/python` 返回，我把它写进持久化。
 *
 * 修复：
 *   - `cwd: os.tmpdir()`（破坏「从 cwd 往上找 pyproject.toml/.venv」）；
 *   - 删掉 env 里能劫持的入口：`UV_PYTHON`（否则 find 立即返回它）、
 *     `VIRTUAL_ENV`、`CONDA_PREFIX`、`PYENV_VERSION`、`UV_PROJECT_ENVIRONMENT`；
 *   - `UV_PYTHON_PREFERENCE=only-managed`（**绝不** fallback 到 system / venv / conda）；
 *   - `UV_PYTHON_DOWNLOADS=never`（防 find 顺手联网装）；
 *   - 结果再过一次 `isUnder(interpreters/)` 兜底（防上面任何隔离失效）。
 *
 * 失败返回 `null`（不抛错）→ 调用方按 `recordManagedPythonPath` 的规则处理。
 */
async function resolveManagedPython(
    uvExecutablePath: string,
    version: string,
    signal?: AbortSignal,
): Promise<string | null> {
    // 隔离 env：不从 buildUvEnv() 出发（它含 process.env.UV_PYTHON，会直接
    // 让 find 返回当前值而跳过扫描）。
    const env: NodeJS.ProcessEnv = { ...process.env };

    delete env.UV_PYTHON;
    delete env.VIRTUAL_ENV;
    delete env.CONDA_PREFIX;
    delete env.PYENV_VERSION;
    delete env.UV_PROJECT_ENVIRONMENT;

    // 确保 uv 只扫**我们**的 interpreters/
    env.UV_PYTHON_INSTALL_DIR = codeRuntimePythonInterpretersDir();
    env.UV_PYTHON_BIN_DIR = codeRuntimeDir("python");
    env.UV_CACHE_DIR = codeRuntimeUvCacheDir();
    env.UV_PYTHON_PREFERENCE = "only-managed";
    env.UV_PYTHON_DOWNLOADS = "never";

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
                // cwd **必须**是"绝对没有项目"的目录（见上方注释）。
                cwd: tmpdir(),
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

        // **取 stdout 最后一行**（更鲁棒：兼容某些 uv 版本在前面 echo 一行
        // 信息、或输出带多余行；单行时等价于原样）。
        //   逐行处理：`.split(/\r?\n/)` → 去掉空行 → 取最后一行。
        //   Windows 上的 `\r` 由 split 的 `\r?\n` 一并处理；
        //   BOM 靠 `.replace(/^\uFEFF/, "")` 处理。
        const lines = result.stdout
            .split(/\r?\n/)
            .map((l) => l.replace(/^\uFEFF/, "").trim())
            .filter((l) => l.length > 0);
        const path = lines.length > 0 ? lines[lines.length - 1]! : "";
        if (!path) {
            Logger.warn(
                `[toolspec:python] uv python find ${version} 输出为空。`,
            );
            return null;
        }

        // 最终兜底：无论上面哪层隔离失效，**不能**接受目录外的路径。
        if (!isUnder(codeRuntimePythonInterpretersDir(), path)) {
            Logger.warn(
                `[toolspec:python] uv python find 返回了解释器目录之外的路径：` +
                `${path}（拒绝；expected under ${codeRuntimePythonInterpretersDir()}）。`,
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
            `[toolspec:python] uv python find ${version} 异常：` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
    }
}

// ── process.env.UV_PYTHON 归属记账 ────────────────────────────────
//
// 语义：
//   - 我们自己设的（weSetUvPython && current === ourUvPythonValue）→ **允许**覆盖 / 清理；
//   - 非我们设的（用户 shell / input.env / 别人改的）→ **尊重，不动**。
let weSetUvPython = false;
let ourUvPythonValue: string | undefined;

/**
 * 在**尊重用户显式意图**的前提下，把 `process.env.UV_PYTHON` 指向给定路径。
 *
 * 当前值是我们自己设的 → 允许覆（**uninstall → reinstall 场景**：重装后持久化
 * 里已经是新路径，process.env.UV_PYTHON 还残留旧路径，旧代码
 * `if (!process.env.UV_PYTHON?.trim())` 会因"非空 → 跳过"而让旧值继续生效）；
 * 非我们设的 → 不动。
 *
 * 返回值：
 *   - `true`  → `process.env.UV_PYTHON` 现在指向 `executablePath`
 *               （本次新设 / 或覆盖了我们自己之前设的值）；
 *   - `false` → 尊重了用户显式设置，未改动 `process.env.UV_PYTHON`
 *               （调用方据此决定不要把 managed Python 的目录叠到 PATH 上）。
 */
function setUvPythonIfOurs(executablePath: string): boolean {
    const current = process.env.UV_PYTHON?.trim();
    if (current) {
        const isOurs = weSetUvPython && current === ourUvPythonValue;
        if (!isOurs) return false;
    }
    process.env.UV_PYTHON = executablePath;
    weSetUvPython = true;
    ourUvPythonValue = executablePath;
    return true;
}

/**
 * 若 `process.env.UV_PYTHON` 仍是我们设的那个值 → 清掉。
 *
 * 用于：
 *   - 持久化 miss / invalid（走 fallback）；
 *   - `probe` 失败（探测不到新版本，让 uv 用旧 managed 或系统 python 兜底）。
 */
function clearUvPythonIfOurs(): void {
    if (
        !weSetUvPython ||
        ourUvPythonValue === undefined ||
        process.env.UV_PYTHON !== ourUvPythonValue
    ) {
        return;
    }
    // 先存值再 clear —— 否则下面日志打印的是 undefined（上一版踩过）。
    const previous = ourUvPythonValue;
    delete process.env.UV_PYTHON;
    weSetUvPython = false;
    ourUvPythonValue = undefined;
    Logger.warn(
        `[toolspec:python] 已清除失效的 process.env.UV_PYTHON（原值：${previous}）。`,
    );
}

// ── 记录（**只**安装时调用） ────────────────────────────────────

const recordInflight = new Map<string, Promise<void>>();

/**
 * 记录 managed Python 的实际路径。
 *
 * **只能在 `pythonApplyPostExtract`（uv python install 刚结束的时刻）调用**。
 * 其它时间不要调 —— 你不在"刚装完"的确定上下文里，探到什么都可能是错的。
 *
 * 流程：
 *   1. 隔离 env + cwd=tmpdir 下跑 `uv python find <version>`（见resolveManagedPython`）；
 *   2. 成功 → base 校验 → 写持久化 → `setUvPythonIfOurs(found)`；
 *   3. 失败 → **不写、不清**（保留上次有效记录 —— 重装同版本时，上次的
 *      记录仍然是对的）。
 *
 * in-flight Map 去重：防并发（正常情况下安装只调 1 次；防御性）。
 */
export async function recordManagedPythonPath(
    uvExecutablePath: string,
    options?: { version?: string; signal?: AbortSignal },
): Promise<void> {
    const version = options?.version ?? PYTHON_DEFAULT_VERSION;
    const signal = options?.signal;
    const key = `${uvExecutablePath}::${version}`;

    const existing = recordInflight.get(key);
    if (existing) return existing;

    const task = (async () => {
        Logger.log(
            `[toolspec:python] 记录 managed Python ${version} 路径...`,
        );
        const found = await resolveManagedPython(
            uvExecutablePath,
            version,
            signal,
        );
        if (!found) {
            Logger.warn(
                `[toolspec:python] 未能定位 managed Python ${version}` +
                `（uv python find 失败 / 返回非 managed / base 外）；` +
                `不写持久化，后续由 uv 走自身 fallback。`,
            );
            return;
        }
        await writePersistentPythonPath({
            version,
            executablePath: found,
            recordedAt: Date.now(),
        });
        setUvPythonIfOurs(found);
    })();

    recordInflight.set(key, task);
    try {
        await task;
    } finally {
        recordInflight.delete(key);
    }
}

// ── 应用（**只读**，每次运行期） ──────────────────────────────────

/**
 * 从持久化读取 managed Python 路径并同步到 `process.env.UV_PYTHON`。
 *
 * 由 `getReadyBinDirs`（python engine ready 时）调；**只读不写**（用户原则：
 * 运行期哪怕文件不存在也不"补救"）。
 *
 * 返回值（本轮新增）：
 *   - 成功应用（`UV_PYTHON` 由我们指向该解释器）→ **返回可执行文件绝对路径**，
 *     供 `getReadyBinDirs` 把其所在 `bin` 目录补进子进程 PATH；
 *   - `missing` / `invalid` / **用户显式设置了 `UV_PYTHON`（非我们设的）** →
 *     **返回 `undefined`**（不把 managed Python 叠到 PATH 上 —— 尊重用户意图）。
 *
 * 行为矩阵（**不**校验 `record.version === PYTHON_DEFAULT_VERSION`）：
 *   - `ok` → `setUvPythonIfOurs(record.executablePath)`；
 *     · **不做** version 检查：record 里是绝对路径、指向存在的 managed
 *       python——即使 `PYTHON_DEFAULT_VERSION` 在升级后变了，用旧的绝对路径
 *       也没有坏处（uv 即使走 fallback 也只能找到旧版本，因为新版本还没装）。
 *       若真的重装，`recordManagedPythonPath` 会重新写新版本、覆写 record，
 *       下一次 `getReadyBinDirs` 会读新值。
 *     · 若 `process.env.UV_PYTHON` 是用户显式设置的（非我们设的），
 *       `setUvPythonIfOurs` 会尊重它（返回 `false`）→ 本函数返回 `undefined`；
 *   - `invalid`（含历史 `.venv` 污染 / 目录外 / 路径失效 / JSON 坏）
 *       → **删除**文件 + warn + `clearUvPythonIfOurs`；
 *   - `missing`（文件不存在）→ 静默 + `clearUvPythonIfOurs`。
 *
 * 后两者之后，uv 会走 `UV_PYTHON_INSTALL_DIR` 扫描（"以前的猜"）——
 * 与上一版一致，但**不再**写错持久化。
 */
export async function applyPersistedPythonPath(): Promise<
    string | undefined
> {
    const probe = await probePersistentPythonPath();

    if (probe.kind === "ok") {
        const applied = setUvPythonIfOurs(probe.record.executablePath);
        return applied ? probe.record.executablePath : undefined;
    } else if (probe.kind === "invalid") {
        Logger.warn(
            `[toolspec:python] 持久化记录无效：${probe.reason}（将删除文件）`,
        );
        await deletePersistentPythonPathFile();
        // fallthrough
    }
    // missing / invalid → fallback：清掉我们的 UV_PYTHON。
    clearUvPythonIfOurs();
    return undefined;
}

export async function pythonApplyPostExtract(
    spec: ToolSpec,
    ctx: PostExtractContext,
): Promise<void> {
    const version =
        (spec.install.postExtractParams?.pythonVersion as string | undefined) ??
        PYTHON_DEFAULT_VERSION;

    // ── 可观测性：显式打印 uv 的镜像源配置 ──
    //
    // 用途：用户问"是否走国内镜像" → 从日志一眼能看出。
    //   之前只有通用的一条 "通过 uv 安装 Python xxx..."，看不出走的是
    //   国内还是国外；若失败则更难判断。
    //
    // 注意：这是**环境变量层面**的确认，不是 uv 的实际 HTTP 请求 URL 确认。
    //   uv 会按 `UV_PYTHON_INSTALL_MIRROR` 拼下载 URL（缺省是 github release
    //   的 `releases/download`）。若想进一步确认，可以在 uv 命令后加
    //   `--verbose`，但那会额外打一层噪音。
    //
    // `buildUvEnv()` 只调用一次并同时传给 execa 与日志 —— 避免两次计算
    //   两份 env 之间可能的漂移。
    const installEnv = buildUvEnv();
    Logger.log(
        `[toolspec:python] 安装 Python ${version} 使用的镜像配置：` +
        `UV_PYTHON_INSTALL_DIR=${installEnv.UV_PYTHON_INSTALL_DIR ?? "(unset)"}；` +
        `UV_PYTHON_INSTALL_MIRROR=${installEnv.UV_PYTHON_INSTALL_MIRROR ?? "(官方源 GitHub)"}；` +
        `UV_DEFAULT_INDEX=${installEnv.UV_DEFAULT_INDEX ?? "(官方源 PyPI)"}；` +
        `isChina=${stableConfig().get("isChina") === true}`,
    );

    Logger.log(`[toolspec:python] 通过 uv 安装 Python ${version}...`);
    await execa(ctx.executablePath, ["python", "install", version], {
        reject: true,
        windowsHide: true,
        env: installEnv,
        timeout: 15 * 60 * 1000,
        cancelSignal: ctx.signal,
    });

    // 安装后**立刻**记录 —— **唯一**的"写持久化"时刻。
    // 此刻上下文最确定（刚执行完 `uv python install`）→ 隔离 env 的 `uv python
    // find` 会返回它刚装的。完成后 `process.env.UV_PYTHON` 已指向实际路径，
    // 用户下一瞬可调 `run_python` / `run_bash` 直接命中。
    await recordManagedPythonPath(ctx.executablePath, {
        version,
        signal: ctx.signal,
    });
}

export { PYTHON_DEFAULT_VERSION };

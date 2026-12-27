// packages/main/src/libs/packages/manager/impl.ts
//
// 包管理器适配层。每个 PackageManagerId 一个实现。
//
// 契约（只做"纯执行 + 解析"，不做状态 / 锁 / 节流）：
//   - install(spec)     ：安装（幂等；已装则不重装）
//   - uninstall(spec)   ：卸载（幂等）
//   - probe(spec)       ：返回"已装则返回版本 + 可执行绝对路径，否则 null"
//   - probeAll(specs)   ：可选，批量探测；缺省时由 manager 逐个 probe
//   - isInstalled(spec) ：快速、只读检查安装产物是否存在（启动清理用）
//   - resolveManagerPath(spec)：定位管理器二进制（供 install 使用，含授权）
//
// ── 入口探测策略（多级回退） ──────────────────────────────────
//
// `executable` / `executableMap[platform]` 的语义是**相对 `root` 的 POSIX 路径**：
//   - `"my-websearch"`           → `<root>/my-websearch(.cmd/.ps1/.bat)`
//   - `"bin/my-websearch"`       → `<root>/bin/my-websearch(...)`
//   - `"bin\\my-websearch.cmd"`  → 也接受（`\` 与 `/` 都会被 `join` 规范化）
//
// 不再由代码**硬编码** `bin/` 子目录。对于一个**不含目录分隔符**的候选名
// （例如 `my-websearch`），会按以下顺序尝试物理路径：
//   1. `<root>/<candidate>`                ← 首选（配置文件 POSIX 相对）
//   2. `<root>/bin/<candidate>`            ← 兼容老落点 / uv 在 Linux 下的落点
//
// 候选的构造仍然遵循"越明确越优先"：
//   1. `executableMap[process.platform]`  （显式，最高优先）
//   2. `spec.executable`                  （基础）
//   3. Windows：`spec.executable + .cmd / .ps1 / .bat`
//              （**仅在未显式声明时**；显式声明不再猜后缀）
//
// 上面所有物理路径都 miss 时，进入**fast-glob 兜底扫描**。
//
// ── uv 的 extras / PEP 508 说明（本轮修复） ─────────────────────
//
// `spec.package` 可能是完整的 PEP 508 requirement（如 `weilink[mcp]`、
// `weilink[mcp]>=1.0`、`weilink[mcp] @ https://...`、`weilink; python>=3.10`）。
// 但 `uv tool list` 输出的包名是**裸名**（`weilink`）—— PEP 508 的 extras
// 只影响"额外依赖解析"，不影响目录名 / 模块名 / 入口名。
//
// 早期 `bareUvPackageName` 只剥了 `==` 与 `@`；对带 `[extras]` 的 spec 会原样
// 返回 `weilink[mcp]` → `entries.get(bare)` 必然 miss → `probe` 判为未装。
// 本轮完全重写裸名提取规则，覆盖 extras / 版本比较符 / marker / URL 四类。
//
// ── PATH 前置到 runtime bin ───────────────────────────────
//
// `uvEnv(binDir?)` / `npmEnv(binDir?)` 会把 `dirname(uv)` / `dirname(npm)`
// 前置到 PATH，保证包安装 / 脚本执行优先看到本地 runtime。
//
// ── uv tool 的目录约定 ────────────────────────────────────────
//
// `uv tool install` 有专门的**工具入口脚本**目录与**工具存储**目录：
//   - `UV_TOOL_BIN_DIR` → 可执行脚本（shim）落点；
//   - `UV_TOOL_DIR`     → tool 的元数据 / 包内容存储。
//
// 现在统一到：
//   - `<runtime>/code/packages/uv/bin/`   —— UV_TOOL_BIN_DIR
//   - `<runtime>/code/packages/uv/tools/` —— UV_TOOL_DIR
//
// ── 镜像源（isChina）─────────────────────────────────────────
//
// - npm：通过 `npm_config_registry` 环境变量注入（**不是** `.npmrc`）。
//   原因：本仓库调用的是 `npm install -g --prefix <root>`，`--prefix`
//   会把 npm 的 `$PREFIX` 改成 `<root>`，从而改变 npm 的 globalconfig
//   路径（`<nodeDir>/etc/npmrc` **不生效**）。`npm_config_registry` 优先级
//   最高，且不受 `--prefix` 影响 —— 是唯一可靠的注入点。
//   选择逻辑集中在 `$libs/toolspec/programmatic/npm-registry.js` 的
//   `pickNpmRegistry()`（可扩展点：未来恢复测速只需改那一处）。
//
// - uv：通过 `UV_DEFAULT_INDEX` / `UV_INDEX_URL` / `UV_PYTHON_INSTALL_MIRROR`
//   注入。用户显式设置优先。
//
// 语义统一为：**用户显式设置的环境变量优先；否则 isChina 时注入国内镜像**。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { stableConfig } from "$libs/store/stable.js";
import {
    PYPI_INDEX,
    PYTHON_BUILD_STANDALONE_MIRROR,
} from "$libs/toolspec/programmatic/python.js";
// ⬇️ 新增：npm registry 选择器（唯一真相源）。
//    npm registry 镜像 URL 只在 `npm-registry.ts` 里出现一次；本文件与
//    `tool-factory.ts` 都走 `pickNpmRegistry()`，保证两处行为一致。
import { pickNpmRegistry } from "$libs/toolspec/programmatic/npm-registry.js";
import {
    codeRuntimeDir,
    codeRuntimePackageRoot,
    codeRuntimePythonInterpretersDir,
    codeRuntimeUvCacheDir,
} from "$libs/utils/sys/dir.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import type { CodeRuntimeEngineStatus } from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import fg from "fast-glob";
import { promises as fs } from "node:fs";
import { delimiter, dirname, join, relative, sep } from "node:path";
import type {
    PackageManagerId,
    PackageProgressReporter,
    PackageSpec,
} from "../types.js";

/** 单次 probe 的返回值。`null` = 未装。 */
export interface ProbeResult {
    version?: string;
    executablePath: string;
    via: "explicit" | "base" | "suffix" | "scan";
    scanRelPath?: string;
}

export interface PackageImpl {
    rootFor(spec: PackageSpec): string;

    executablePath(spec: PackageSpec): string;

    isInstalled(spec: PackageSpec): Promise<boolean>;

    resolveManagerPath(spec: PackageSpec): Promise<string>;

    install(
        spec: PackageSpec,
        signal?: AbortSignal,
        onProgress?: PackageProgressReporter,
    ): Promise<void>;
    uninstall(spec: PackageSpec, signal?: AbortSignal): Promise<void>;

    probe(spec: PackageSpec, signal?: AbortSignal): Promise<ProbeResult | null>;

    probeAll?(
        specs: readonly PackageSpec[],
        signal?: AbortSignal,
    ): Promise<Map<string, ProbeResult | null>>;
}

function firstNonEmpty(list: readonly string[]): string | undefined {
    return list.map((s) => s.trim()).find(Boolean);
}

async function fileExists(path: string): Promise<boolean> {
    try {
        const info = await fs.stat(path);
        return info.isFile();
    } catch {
        return false;
    }
}

/**
 * 提取 PEP 508 requirement 的**裸包名**（去掉 extras / 版本 / marker / URL）。
 *
 * `uv tool list` 输出的包名是裸名（如 `weilink`），`spec.package` 则可能
 * 是完整的 PEP 508 requirement（如 `weilink[mcp]`、`weilink[mcp]>=1.0;
 * python_version>="3.10"`、`weilink[mcp] @ git+https://...`）。两者做
 * 键查找前必须先提取裸名，否则 `entries.get(...)` 必然 miss。
 *
 * ── 为什么传 extras 是有意义的设计 ──
 *
 * `weilink[mcp]`：extras（`[mcp]`）只影响"安装时额外解析的依赖集合"
 * （相当于可选依赖），**不改变**目录名 / 模块名 / 入口名 —— 三者都是
 * `weilink`。因此 `executable: "weilink"` 与 catalog 写法都是对的，
 * 问题只在探测环节。
 *
 * ── 剥离顺序（顺序敏感） ──
 *   1. `;` 之后 → 环境 marker（PEP 508 `marker`），与包名无关；
 *   2. `@` 之后 → direct URL reference（PEP 508 `url_req`）；
 *   3. `[...]` → extras（PEP 508 `extras`）；
 *   4. `>= <= == != ~= < > ===` → 版本约束（PEP 440 `version_specifier`）。
 *
 * 刻意**不**做 PEP 503 归一化（把 `_`/`.` 转 `-` + 小写）：`uv tool list`
 * 输出的包名已经是归一化形式；若我们对 spec.package 做归一化会与"直接
 * 传递的原始字符串"产生歧义。保持「原样提取裸名」。若未来遇到大小写 /
 * 下划线差异导致 miss 的 case，可以在调用点两端归一化后再查表。
 *
 * 示例：
 *   `weilink` → `weilink`
 *   `weilink[mcp]` → `weilink`
 *   `weilink[mcp]==0.1.0` → `weilink`
 *   `weilink>=1.0,<2.0` → `weilink`
 *   `weilink[mcp]; python_version>="3.10"` → `weilink`
 *   `weilink[mcp] @ git+https://example.com/weilink` → `weilink`
 *   `weilink[e1,e2] @ https://x/y; sys_platform == "linux"` → `weilink`
 */
function bareUvPackageName(pkg: string): string {
    // 1) 剥 marker：`pkg[specreq]; marker` —— `;` 之后是 marker，与裸名无关。
    let s = pkg.split(";")[0]!.trim();

    // 2) 剥 direct URL reference：`pkg[specreq] @ url` —— `@` 之后是 URL。
    //    PEP 508 里 `@` 只出现在 URL 位置（版本约束用 `==` 等）。
    //    `atIdx > 0` 是因为裸名本身不以 `@` 开头 —— 以 `@` 开头的是 npm
    //    scoped package（`@scope/pkg`），不属于 uv 语义；若真出现，`atIdx`
    //    为 0 不截断，让第 3/4 步决定。
    const atIdx = s.indexOf("@");
    if (atIdx > 0) {
        s = s.slice(0, atIdx).trim();
    }

    // 3) 剥 extras：`pkg[extra1,extra2]` —— `[` 起是 extras 列表。
    //    `bracketIdx > 0` 同上：包名不以 `[` 开头。
    const bracketIdx = s.indexOf("[");
    if (bracketIdx > 0) {
        s = s.slice(0, bracketIdx).trim();
    }

    // 4) 剥版本约束：`pkg>=1.0` / `pkg==1.0` / `pkg~=1.0` / `pkg===1.0` 等。
    //    用正则找到第一个版本操作符位置，只保留左侧。`search` 返回 -1
    //    表示没有版本操作符，不截断。
    const versionMatch = s.match(/^(.*?)(?:===|==|!=|<=|>=|<|>|~=)/);
    if (versionMatch) {
        s = versionMatch[1]!.trim();
    }

    return s;
}

function bareNpmPackageName(pkg: string): string {
    const at = pkg.lastIndexOf("@");
    return at > 0 ? pkg.slice(0, at) : pkg;
}

// ─────────────────────────────────────────────────────────────
// 入口候选解析（uv / npm 共用）
// ─────────────────────────────────────────────────────────────

const WINDOWS_EXECUTABLE_SUFFIXES = [".cmd", ".ps1", ".bat"] as const;

type ExecutableVia = "explicit" | "base" | "suffix";

interface ExecutableCandidate {
    name: string;
    via: ExecutableVia;
    basename: string;
}

function normalizeExecutableName(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const unified = trimmed.replace(/\\/g, "/");
    if (unified.startsWith("/")) return null;
    if (/^[A-Za-z]:/.test(unified)) return null;

    const parts = unified.split("/").filter((s) => s.length > 0);
    if (parts.length === 0) return null;
    for (const part of parts) {
        if (part === "." || part === "..") return null;
    }
    return parts.join("/");
}

function executableCandidates(spec: PackageSpec): ExecutableCandidate[] {
    const out: ExecutableCandidate[] = [];
    const seen = new Set<string>();

    const push = (raw: string, via: ExecutableVia): void => {
        const normalized = normalizeExecutableName(raw);
        if (!normalized) return;
        if (seen.has(normalized)) return;
        seen.add(normalized);
        out.push({
            name: normalized,
            via,
            basename: normalized.split("/").pop() ?? normalized,
        });
    };

    const explicit = spec.executableMap?.[process.platform];
    if (explicit) push(explicit, "explicit");

    const base = spec.executable;
    if (base) push(base, "base");

    const hasExplicit = explicit !== undefined;
    if (process.platform === "win32" && !hasExplicit && base) {
        const lowered = base.toLowerCase();
        const hasKnownSuffix = WINDOWS_EXECUTABLE_SUFFIXES.some((s) =>
            lowered.endsWith(s),
        );
        if (!hasKnownSuffix) {
            for (const suffix of WINDOWS_EXECUTABLE_SUFFIXES) {
                push(`${base}${suffix}`, "suffix");
            }
        }
    }

    return out;
}

function physicalRelCandidates(candidate: ExecutableCandidate): string[] {
    const hasDir = candidate.name.includes("/");
    if (hasDir) return [candidate.name];
    return [candidate.name, `bin/${candidate.name}`];
}

function isUnder(root: string, path: string): boolean {
    const rel = relative(root, path);
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return false;
    return rel.split(sep)[0] !== "..";
}

// ─────────────────────────────────────────────────────────────
// fast-glob 兜底扫描
// ─────────────────────────────────────────────────────────────

const SCAN_SKIP_DIR_NAMES: ReadonlySet<string> = new Set([
    "node_modules",
    "vendor",
    "src",
    "lib",
    "dist",
    "build",
    "out",
    "out-tsc",
    "test",
    "tests",
    "__tests__",
    "spec",
    "specs",
    "__mocks__",
    ".git",
    ".svn",
    ".hg",
    ".github",
    ".cache",
    ".npm",
]);

async function scanCandidatesUnder(
    root: string,
    candidates: readonly ExecutableCandidate[],
): Promise<string[]> {
    if (candidates.length === 0) return [];

    const basenames = [...new Set(candidates.map((c) => c.basename))];
    const pattern =
        basenames.length === 1
            ? `**/${basenames[0]}`
            : `**/{${basenames.join(",")}}`;

    const ignore = [...SCAN_SKIP_DIR_NAMES].map((name) => `**/${name}/**`);

    let matches: string[];
    try {
        matches = await fg(pattern, {
            cwd: root,
            absolute: true,
            onlyFiles: true,
            dot: false,
            followSymbolicLinks: false,
            ignore,
            deep: 4,
            caseSensitiveMatch:
                process.platform === "win32" ? false : true,
        });
    } catch (error) {
        Logger.warn(
            `[packages:scan] fast-glob 扫描失败（root=${root}）：${error instanceof Error ? error.message : String(error)
            }`,
        );
        return [];
    }

    const safe: string[] = [];
    for (const path of matches) {
        if (!isUnder(root, path)) {
            Logger.warn(
                `[packages:scan] 跳过疑似逃逸路径：${path}（root=${root}）`,
            );
            continue;
        }
        if (await fileExists(path)) safe.push(path);
    }

    safe.sort((a, b) => {
        const da = relative(root, a).split(sep).length;
        const db = relative(root, b).split(sep).length;
        if (da !== db) return da - db;
        return a.localeCompare(b);
    });
    return safe;
}

// ─────────────────────────────────────────────────────────────
// 统一的 probe 主逻辑
// ─────────────────────────────────────────────────────────────

async function resolveExecutableAcrossRootAndBin(
    spec: PackageSpec,
    root: string,
    transformName: (name: string) => string,
    onWarn: (message: string) => void,
): Promise<ProbeResult | null> {
    const candidates = executableCandidates(spec);
    if (candidates.length === 0) {
        Logger.warn(
            `[packages] spec=${spec.id} 没有任何合法的 executable / executableMap 候选，无法探测。`,
        );
        return null;
    }

    for (const candidate of candidates) {
        for (const rel of physicalRelCandidates(candidate)) {
            const fileName = transformName(rel);
            const path = join(root, fileName);
            if (!isUnder(root, path)) {
                Logger.warn(
                    `[packages] spec=${spec.id} 跳过路径逃逸候选：${fileName}`,
                );
                continue;
            }
            if (await fileExists(path)) {
                return {
                    executablePath: path,
                    via: candidate.via,
                };
            }
        }
    }

    const tried = candidates
        .map((c) => `[${c.via}] ${c.name}`)
        .join(", ");
    onWarn(
        `[packages] spec=${spec.id} 在 root=${root} 下未命中候选入口 ` +
        `(${tried})；进入 fast-glob 兜底扫描。`,
    );

    const scanned = await scanCandidatesUnder(root, candidates);
    if (scanned.length === 0) {
        Logger.error(
            `[packages] spec=${spec.id} fast-glob 兜底扫描也未找到入口；` +
            `候选=[${tried}] root=${root}`,
        );
        return null;
    }

    const hit = scanned[0]!;
    const relHit = relative(root, hit).split(sep).join("/");
    Logger.info(
        `[packages] spec=${spec.id} 通过 fast-glob 兜底命中入口：${relHit}` +
        (scanned.length > 1
            ? `（另有 ${scanned.length - 1} 个候选，按层数取最浅）`
            : ""),
    );

    return {
        executablePath: hit,
        via: "scan",
        scanRelPath: relHit,
    };
}

async function checkInstalledAcrossRootAndBin(
    spec: PackageSpec,
    root: string,
    transformName: (name: string) => string,
): Promise<boolean> {
    const candidates = executableCandidates(spec);
    for (const candidate of candidates) {
        for (const rel of physicalRelCandidates(candidate)) {
            const fileName = transformName(rel);
            const path = join(root, fileName);
            if (!isUnder(root, path)) continue;
            if (await fileExists(path)) return true;
        }
    }
    return false;
}

// ─────────────────────────────────────────────────────────────
// 运行时依赖 + 管理器路径解析
// ─────────────────────────────────────────────────────────────

interface RuntimeDependency {
    runtimeId: string;
    managerLabel: PackageManagerId;
    mainKey: string;
}

const RUNTIME_DEPS: Record<PackageManagerId, RuntimeDependency> = {
    uv: { runtimeId: "python", managerLabel: "uv", mainKey: "uv" },
    npm: { runtimeId: "nodejs", managerLabel: "npm", mainKey: "node" },
};

async function locateNpmFromNode(
    nodeExecutablePath: string,
): Promise<string> {
    const nodeDir = dirname(nodeExecutablePath);
    const isWin = process.platform === "win32";
    const candidates = isWin
        ? [
            join(nodeDir, "npm.cmd"),
            join(nodeDir, "bin", "npm.cmd"),
        ]
        : [
            join(nodeDir, "npm"),
            join(nodeDir, "bin", "npm"),
        ];

    for (const candidate of candidates) {
        try {
            const info = await fs.stat(candidate);
            if (info.isFile()) return candidate;
        } catch {
            // 不存在：继续下一个候选项。
        }
    }

    throw new Error(
        `nodejs 运行时缺少 npm（已检查 ${candidates.length} 处：${candidates.join(
            ", ",
        )}）。` +
        `请在「软件」页重新启用 nodejs 运行时以重新安装。`,
    );
}

const MANAGER_PATH_FROM_PRIMARY: Record<
    PackageManagerId,
    (primaryExecutablePath: string) => Promise<string>
> = {
    uv: async (primary) => primary,
    npm: locateNpmFromNode,
};

async function resolveManagerPathForRead(
    dep: RuntimeDependency,
    spec: PackageSpec,
): Promise<string | null> {
    if (spec.managerPath?.trim()) return spec.managerPath.trim();

    let status: CodeRuntimeEngineStatus | undefined;
    try {
        status = appLife.coderuntime.getState(dep.runtimeId);
    } catch (error) {
        Logger.debug(
            `[packages] appLife.coderuntime 尚未注入，视为 ${dep.runtimeId
            } 未就绪：${error instanceof Error ? error.message : String(error)
            }`,
        );
        return null;
    }

    if (status?.state !== "ready" || !status.executablePath) {
        return null;
    }
    try {
        await fs.access(status.executablePath);
    } catch {
        return null;
    }

    try {
        return await MANAGER_PATH_FROM_PRIMARY[dep.managerLabel](
            status.executablePath,
        );
    } catch {
        return null;
    }
}

/**
 * ✨ 给依赖解析器用的对外入口：拿到 npm 绝对路径（只读、不授权、不 spawn）。
 */
export async function resolveNpmPathForRead(
    spec: PackageSpec,
): Promise<string | null> {
    return resolveManagerPathForRead(RUNTIME_DEPS.npm, spec);
}

function buildPurpose(
    dep: RuntimeDependency,
    operation: "安装" | "卸载",
    spec: PackageSpec,
): string {
    return `${operation}软件包 ${spec.package}（通过 ${dep.managerLabel}）`;
}

async function resolveManagerPathForInstall(
    dep: RuntimeDependency,
    operation: "安装" | "卸载",
    spec: PackageSpec,
): Promise<string> {
    if (spec.managerPath?.trim()) return spec.managerPath.trim();

    await appLife.coderuntime.ensureEngineReadyOrThrow(dep.runtimeId, {
        purpose: buildPurpose(dep, operation, spec),
    });

    const runtime = await appLife.coderuntime.assertReady(dep.runtimeId);
    const primary = runtime.executables[dep.mainKey];
    if (!primary) {
        throw new Error(
            `[packages] ${dep.runtimeId} 运行时就绪但缺少可执行文件 "${dep.mainKey}"。` +
            `请重新启用该运行时。`,
        );
    }
    return MANAGER_PATH_FROM_PRIMARY[dep.managerLabel](primary);
}

function prependPath(env: NodeJS.ProcessEnv, binDir: string): void {
    if (!binDir) return;
    const prev = env.PATH ?? "";
    env.PATH = prev ? `${binDir}${delimiter}${prev}` : binDir;
}

function uvToolBinDir(): string {
    return codeRuntimePackageRoot("uv", "bin");
}

function uvToolStoreDir(): string {
    return codeRuntimePackageRoot("uv", "tools");
}

function uvEnv(binDir?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (binDir) prependPath(env, binDir);

    // ── Bug 修复 A：`UV_INSTALL_DIR` ──
    //
    // 上一版写的是 `codeRuntimeDir("python", "bin")` —— **从未存在**（我们从
    // archive 手工解压 uv 二进制，没走 `uv self install`，不会创建 `bin/`）。
    // 与 `python.runtime.ts#buildUvEnv` 里同名 env 的语义
    // （`codeRuntimeDir("python")` = uv 二进制所在目录）**不一致**。
    // 虽然 `UV_INSTALL_DIR` 对 `uv tool install` 不是核心变量（`UV_TOOL_BIN_DIR`
    // 才是），但保留不一致会导致未来依赖时踩雷。改为与 buildUvEnv 对齐。
    env.UV_INSTALL_DIR = codeRuntimeDir("python");

    // ── Bug 修复 B：`UV_PYTHON_PREFERENCE` + `UV_PYTHON_BIN_DIR` ──
    //
    // `uv tool install` 需要优先选 managed Python（我们装的 3.15.2），否则
    // 可能走系统 python —— 与 `python.runtime.ts#buildUvEnv` 里设的
    // `UV_PYTHON_PREFERENCE=managed` 不一致。
    // 该 env 影响 `uv tool install` 建 venv 时选哪个 Python。
    // **用户显式设置优先**（与 buildUvEnv 同款语义）。
    //
    // 本轮新增 `UV_PYTHON_BIN_DIR`：与 `buildUvEnv` 对齐。
    // 声明：`UV_PYTHON_BIN_DIR = codeRuntimeDir("python")`（uv 二进制所在）。
    // 意义：`uv python install` 时它决定 shim 落点 —— 若不设，uv 默认落
    // `~/.local/bin`（用户 home 污染）。`buildUvEnv` 早已设过；impl.ts
    // 之前漏了 —— 对齐后两条路径（用户脚本 vs 系统装的包）语义一致。
    if (!env.UV_PYTHON_PREFERENCE?.trim()) {
        env.UV_PYTHON_PREFERENCE = "managed";
    }
    env.UV_PYTHON_BIN_DIR = codeRuntimeDir("python");

    // ⚠️ `uv tool install` 读这两个变量，不读 `UV_INSTALL_DIR`。
    env.UV_TOOL_BIN_DIR = uvToolBinDir();
    env.UV_TOOL_DIR = uvToolStoreDir();

    env.UV_PYTHON_INSTALL_DIR = codeRuntimePythonInterpretersDir();
    env.UV_CACHE_DIR = codeRuntimeUvCacheDir();

    // ── isChina 时注入国内镜像（用户显式优先） ──
    //
    // 语义：仅当用户**未显式设置**时，才注入国内镜像；避免静默覆盖用户
    // 显式设置（企业内网镜像 / 自定义源等）。
    if (stableConfig().get("isChina")) {
        if (!env.UV_PYTHON_INSTALL_MIRROR?.trim()) {
            const mirror = firstNonEmpty(PYTHON_BUILD_STANDALONE_MIRROR.china);
            if (mirror) env.UV_PYTHON_INSTALL_MIRROR = mirror;
        }
        if (
            !env.UV_DEFAULT_INDEX?.trim() &&
            !env.UV_INDEX_URL?.trim()
        ) {
            const index = firstNonEmpty(PYPI_INDEX.china);
            if (index) {
                env.UV_DEFAULT_INDEX = index;
                env.UV_INDEX_URL = index;
            }
        }
    }
    return env;
}

// ⬇️ 改动：通过 `pickNpmRegistry()` 统一选择逻辑。
function npmEnv(binDir?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (binDir) prependPath(env, binDir);

    env.npm_config_audit = "false";
    env.npm_config_fund = "false";
    env.npm_config_progress = "false";

    // 镜像选择：用户显式（process.env.npm_config_registry）> isChina 第一个。
    // 选择逻辑集中在 `pickNpmRegistry()`，与 `tool-factory.ts` 的
    // `installNodeDependencies()` 共用一份 —— 保证"两处行为一致"。
    const registry = pickNpmRegistry({
        explicit: process.env.npm_config_registry,
    });
    if (registry) env.npm_config_registry = registry;

    return env;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

// ─────────────────────────────────────────────────────────────
// uv 专用辅助
// ─────────────────────────────────────────────────────────────

function parseUvToolList(
    stdout: string,
): Map<string, { version?: string }> {
    const out = new Map<string, { version?: string }>();
    for (const line of stdout.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith("-") || line.startsWith(" ")) continue;
        const m = line.match(/^(\S+)\s+v?(\S+)(?:\s+.*)?$/);
        if (!m) continue;
        out.set(m[1]!, { version: m[2] });
    }
    return out;
}

function uvTransformName(rel: string): string {
    if (process.platform !== "win32") return rel;
    return rel.toLowerCase().endsWith(".exe") ? rel : `${rel}.exe`;
}

/**
 * ✨ 本轮修复：除 `bareUvPackageName` 之外，还给 `probeUvForSpec` 增加
 * **store 目录兜底搜索**。
 *
 * 背景：
 *   1. `bareUvPackageName` 之前未剥 extras → `entries.get("weilink[mcp]")`
 *      miss。这是本轮主 bug，已由新的裸名提取修复。
 *   2. 有些包（`uv tool install <pkg>[extras]`）在个别 uv 版本 / 平台下，
 *      可执行文件不在 `UV_TOOL_BIN_DIR`（顶层 shim），而在
 *      `UV_TOOL_DIR/<bare>/bin/`（uv venv 结构）——把可执行文件放进
 *      tool 内部 venv，靠 `UV_TOOL_BIN_DIR` 里的 shell hook 或 PATH 暴露。
 *      `probe` 只查 `uvToolBinDir()` 时也 miss。
 *
 * 修复策略（**只兜底，不改主路径**）：
 *   - 主路径 = `uvToolBinDir()`，与历史 100% 一致；命中即返回（无回归）；
 *   - 主路径 miss 才查 `uvToolStoreDir()/<bare>`——用同一个
 *     `resolveExecutableAcrossRootAndBin`（root 之下 `executable` 与
 *     `bin/executable` 都会被 `<root>/<candidate>` / `<root>/bin/<candidate>`
 *     两条物理路径试到）。
 */
async function probeUvForSpec(
    spec: PackageSpec,
    entries: Map<string, { version?: string }>,
): Promise<ProbeResult | null> {
    const bare = bareUvPackageName(spec.package);
    const entry = entries.get(bare) ?? entries.get(spec.package);
    if (!entry) return null;

    // ── 主路径：`uvToolBinDir()`（历史 100% 命中路径） ──
    const root = uvToolBinDir();
    const primaryResult = await resolveExecutableAcrossRootAndBin(
        spec,
        root,
        uvTransformName,
        (message) =>
            Logger.warn(
                `[packages:uv] ${message}`,
            ),
    );
    if (primaryResult) {
        return {
            version: entry.version,
            executablePath: primaryResult.executablePath,
            via: primaryResult.via,
            ...(primaryResult.scanRelPath
                ? { scanRelPath: primaryResult.scanRelPath }
                : {}),
        };
    }

    // ── 兜底（防御性）：`uvToolStoreDir()/<bare>/` ──
    //
    // UV_TOOL_DIR 里的 tool 目录结构是 `<bare>/{bin,lib,pyvenv.cfg,...}`。
    // 把 `<bare>` 作为 root，`resolveExecutableAcrossRootAndBin` 会试：
    //   - `<bare>/<executable>`
    //   - `<bare>/bin/<executable>`
    // 两条路径，覆盖 uv venv 结构。
    //
    // 主路径命中就 return 了；能走到这里的都是主路径 miss 的情况，
    // 对历史包无影响。
    const fallbackRoot = join(uvToolStoreDir(), bare);
    const fallbackResult = await resolveExecutableAcrossRootAndBin(
        spec,
        fallbackRoot,
        uvTransformName,
        () => {
            // 静默：主路径已 warn 过；这里是兜底尝试，不重复报警。
        },
    );
    if (fallbackResult) {
        Logger.info(
            `[packages:uv] spec=${spec.id} 兜底从 UV_TOOL_DIR 命中入口：` +
            `${fallbackResult.executablePath}（bare=${bare}）`,
        );
        return {
            version: entry.version,
            executablePath: fallbackResult.executablePath,
            via: fallbackResult.via,
            ...(fallbackResult.scanRelPath
                ? { scanRelPath: fallbackResult.scanRelPath }
                : {}),
        };
    }

    return null;
}

/**
 * ✨ 与 `probeUvForSpec` 一致：`isInstalled` 也要能兜底从 `UV_TOOL_DIR`
 * 命中。否则启动期 `#reconcileInstalledSpecs` 用 `isInstalled` 会误判
 * "入口不存在" → 删状态记录。
 *
 * 主路径 + 兜底的语义与 `probeUvForSpec` 完全对齐：主路径先查，miss 才查
 * store 目录；对历史包无回归。
 */
async function checkUvInstalled(spec: PackageSpec): Promise<boolean> {
    if (
        await checkInstalledAcrossRootAndBin(
            spec,
            uvToolBinDir(),
            uvTransformName,
        )
    ) {
        return true;
    }
    const bare = bareUvPackageName(spec.package);
    return checkInstalledAcrossRootAndBin(
        spec,
        join(uvToolStoreDir(), bare),
        uvTransformName,
    );
}

const uvImpl: PackageImpl = {
    rootFor: () => uvToolStoreDir(),

    executablePath(spec) {
        const name =
            spec.executableMap?.[process.platform]?.trim() ||
            spec.executable;
        const fileName = uvTransformName(name.replace(/\\/g, "/"));
        return join(uvToolBinDir(), fileName);
    },

    async isInstalled(spec) {
        return checkUvInstalled(spec);
    },

    async resolveManagerPath(spec) {
        return resolveManagerPathForInstall(RUNTIME_DEPS.uv, "安装", spec);
    },

    async probe(spec) {
        const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
        if (!uv) return null;
        const result = await runCommand({
            executable: uv,
            args: ["tool", "list"],
            cwd: process.cwd(),
            env: uvEnv(dirname(uv)),
            timeoutMs: 30_000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            Logger.warn(
                `[packages:uv] uv tool list 失败（exit=${result.exit_code
                }）：` + (result.stderr || result.stdout).trim(),
            );
            return null;
        }
        const entries = parseUvToolList(result.stdout);
        return probeUvForSpec(spec, entries);
    },

    async probeAll(specs, signal) {
        if (specs.length === 0) return new Map();

        const groups = new Map<string, PackageSpec[]>();
        for (const spec of specs) {
            const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
            if (!uv) continue;
            const list = groups.get(uv) ?? [];
            list.push(spec);
            groups.set(uv, list);
        }

        const out = new Map<string, ProbeResult | null>();
        for (const spec of specs) out.set(spec.id, null);

        if (groups.size === 0) return out;

        await Promise.all(
            [...groups.entries()].map(async ([uv, group]) => {
                if (signal?.aborted) throw new Error("探测已取消。");
                const result = await runCommand({
                    executable: uv,
                    args: ["tool", "list"],
                    cwd: process.cwd(),
                    env: uvEnv(dirname(uv)),
                    timeoutMs: 30_000,
                    stdin: "ignore",
                });
                if (result.exit_code !== 0) {
                    Logger.warn(
                        `[packages:uv] uv tool list 失败（${uv}，exit=${result.exit_code
                        }）：` +
                        (result.stderr || result.stdout).trim(),
                    );
                    return;
                }
                const entries = parseUvToolList(result.stdout);
                await Promise.all(
                    group.map(async (spec) => {
                        out.set(
                            spec.id,
                            await probeUvForSpec(spec, entries),
                        );
                    }),
                );
            }),
        );
        return out;
    },

    async install(spec, signal, onProgress) {
        const uv = await this.resolveManagerPath(spec);
        await fs.mkdir(uvToolBinDir(), { recursive: true });
        await fs.mkdir(uvToolStoreDir(), { recursive: true });
        onProgress?.({
            phase: "installing",
            message: `正在执行 uv tool install ${spec.package}…`,
            progress: 25,
        });
        // ✨ `spec.installArgs` —— 传给 `uv tool install` 的额外参数。
        //    典型：`--python 3.12`（强制在指定的 Python 版本下解析依赖，
        //    避开系统默认 Python 缺少 wheel 的问题，如 cadquery-ocp）。
        //    位置放在 `--force` 之后、`spec.package` 之前，避免与 package
        //    位置参数 / extras 的潜在交互。
        const extraArgs = spec.installArgs ?? [];
        // ── 可观测性：显式记录 env 里的镜像与 Python 偏好 ──
        //
        // 用户日志里可直接确认是不是走国内 pypi（`UV_DEFAULT_INDEX` 有值
        //   即国内，或来自用户显式 process.env 的同名 set）。
        // 与 `python.runtime.ts#buildUvEnv` 保持同一份语义 —— 只在此处 log
        //   一次（`uvEnv` 本身被 `probe` / `uninstall` 多处调用，作为工具
        //   函数不宜打 log —— 会刷屏）。
        //
        // env 的构造只做一次：传给 `runCommand` 与 log 共用，避免重复计算。
        //   注意 `runCommand` 内部会 `{ ...env }` clone 后 prepend manager
        //   dirs —— **不 mutate 我们传进去的这个对象**，所以 log 之后取值是
        //   稳定的。
        const env = uvEnv(dirname(uv));
        Logger.log(
            `[packages:uv] uv tool install ${spec.package}：` +
            `UV_DEFAULT_INDEX=${env.UV_DEFAULT_INDEX ?? "(官方源 PyPI)"}；` +
            `UV_PYTHON_PREFERENCE=${env.UV_PYTHON_PREFERENCE ?? "(unset)"}；` +
            `isChina=${stableConfig().get("isChina") === true}`,
        );
        const result = await runCommand({
            executable: uv,
            args: ["tool", "install", "--force", ...extraArgs, spec.package],
            cwd: process.cwd(),
            env,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            stdin: "ignore",
        });
        if (signal?.aborted) throw new Error("安装已取消。");
        if (result.exit_code !== 0) {
            throw new Error(
                `uv tool install ${spec.package} 失败（exit=${result.exit_code
                }）：` + (result.stderr || result.stdout).trim(),
            );
        }
        onProgress?.({
            phase: "installing",
            message: `uv tool install ${spec.package} 已完成，准备校验…`,
            progress: 75,
        });
    },

    async uninstall(spec) {
        const uv = await resolveManagerPathForRead(RUNTIME_DEPS.uv, spec);
        if (!uv) return;
        const result = await runCommand({
            executable: uv,
            // ✨ 修复：uv tool uninstall 只接受**裸名**（PEP 508 extras 是
            // 安装期的概念，uninstall 不需要）；`bareUvPackageName` 修复后
            // 这里也顺带正确，不再是 `weilink[mcp]` 这种无效命令。
            args: ["tool", "uninstall", bareUvPackageName(spec.package)],
            cwd: process.cwd(),
            env: uvEnv(dirname(uv)),
            timeoutMs: 5 * 60 * 1000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            const text = `${result.stderr}\n${result.stdout}`;
            if (!/is not installed|not installed/i.test(text)) {
                throw new Error(
                    `uv tool uninstall ${spec.package} 失败：${text.trim()}`,
                );
            }
        }
    },
};

// ─────────────────────────────────────────────────────────────
// npm
// ─────────────────────────────────────────────────────────────

function npmExecutablePathFor(spec: PackageSpec, rel: string): string {
    const dir = codeRuntimePackageRoot("npm", spec.id);
    return join(dir, rel.replace(/\\/g, "/"));
}

const npmImpl: PackageImpl = {
    rootFor: (spec) => codeRuntimePackageRoot("npm", spec.id),

    executablePath(spec) {
        const name =
            spec.executableMap?.[process.platform]?.trim() ||
            spec.executable;
        return npmExecutablePathFor(spec, name);
    },

    async isInstalled(spec) {
        const root = codeRuntimePackageRoot("npm", spec.id);
        return checkInstalledAcrossRootAndBin(spec, root, (rel) => rel);
    },

    async resolveManagerPath(spec) {
        return resolveManagerPathForInstall(RUNTIME_DEPS.npm, "安装", spec);
    },

    async probe(spec) {
        const npm = await resolveManagerPathForRead(RUNTIME_DEPS.npm, spec);
        if (!npm) return null;
        const root = this.rootFor(spec);
        const result = await runCommand({
            executable: npm,
            args: [
                "ls",
                "-g",
                "--prefix",
                root,
                "--json",
                "--depth=0",
                spec.package,
            ],
            cwd: process.cwd(),
            env: npmEnv(dirname(npm)),
            timeoutMs: 30_000,
            stdin: "ignore",
        });
        try {
            const parsed = JSON.parse(result.stdout || "{}") as {
                dependencies?: Record<string, { version?: string }>;
            };
            const bare = bareNpmPackageName(spec.package);
            const entry =
                parsed.dependencies?.[spec.package] ??
                parsed.dependencies?.[bare];
            if (!entry) return null;

            const hit = await resolveExecutableAcrossRootAndBin(
                spec,
                root,
                (rel) => rel,
                (message) =>
                    Logger.warn(
                        `[packages:npm] ${message}`,
                    ),
            );
            if (!hit) return null;

            return {
                version: entry.version,
                executablePath: hit.executablePath,
                via: hit.via,
                ...(hit.scanRelPath ? { scanRelPath: hit.scanRelPath } : {}),
            };
        } catch (error) {
            Logger.warn(
                `[packages:npm] 解析 ${spec.package} 的 ls 输出失败：` +
                `${error instanceof Error
                    ? error.message
                    : String(error)
                }`,
            );
            return null;
        }
    },

    async install(spec, _signal, onProgress) {
        const npm = await this.resolveManagerPath(spec);
        const root = this.rootFor(spec);
        await fs.mkdir(root, { recursive: true });
        onProgress?.({
            phase: "installing",
            message: `正在执行 npm install -g ${spec.package}…`,
            progress: 25,
        });
        // ✨ `spec.installArgs` —— 传给 `npm install -g` 的额外参数。
        //    典型：`--legacy-peer-deps`。
        const extraArgs = spec.installArgs ?? [];
        const result = await runCommand({
            executable: npm,
            args: [
                "install",
                "-g",
                "--prefix",
                root,
                "--no-audit",
                "--no-fund",
                ...extraArgs,
                spec.package,
            ],
            cwd: process.cwd(),
            env: npmEnv(dirname(npm)),
            timeoutMs: DEFAULT_TIMEOUT_MS,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            throw new Error(
                `npm install -g ${spec.package} 失败（exit=${result.exit_code
                }）：` + (result.stderr || result.stdout).trim(),
            );
        }
        onProgress?.({
            phase: "installing",
            message: `npm install -g ${spec.package} 已完成，准备校验…`,
            progress: 75,
        });
    },

    async uninstall(spec) {
        const npm = await resolveManagerPathForRead(RUNTIME_DEPS.npm, spec);
        if (!npm) return;
        const root = this.rootFor(spec);
        const result = await runCommand({
            executable: npm,
            args: [
                "uninstall",
                "-g",
                "--prefix",
                root,
                "--no-audit",
                "--no-fund",
                bareNpmPackageName(spec.package),
            ],
            cwd: process.cwd(),
            env: npmEnv(dirname(npm)),
            timeoutMs: 5 * 60 * 1000,
            stdin: "ignore",
        });
        if (result.exit_code !== 0) {
            const text = `${result.stderr}\n${result.stdout}`;
            if (!/not installed|not found/i.test(text)) {
                throw new Error(
                    `npm uninstall -g ${spec.package} 失败：${text.trim()}`,
                );
            }
        }
    },
};

export const PACKAGE_IMPLS: Record<PackageManagerId, PackageImpl> = {
    uv: uvImpl,
    npm: npmImpl,
};
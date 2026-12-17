// packages/main/src/libs/packages/manager/impl.ts
//
// 包管理器适配层。每个 PackageManagerId 一个实现。
//
// 契约（只做“纯执行 + 解析”，不做状态 / 锁 / 节流）：
//   - install(spec)     ：安装（幂等；已装则不重装）
//   - uninstall(spec)   ：卸载（幂等）
//   - probe(spec)       ：返回“已装则返回版本 + 可执行绝对路径，否则 null”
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
// 上面所有物理路径都 miss 时，进入**fast-glob 兜底扫描**：
//   - 从 `root` 起递归扫描（depth 有限）；
//   - 跳过已知"不可能放入口"的目录（node_modules / src / lib / dist / test / .git …）；
//   - 文件名必须与某个候选的 `basename` **完全相等**；
//   - 结果只接受普通文件、且路径必须仍在 `root` 之下（防符号链接逃逸）。
//
// ── PATH 前置到 runtime bin ───────────────────────────────
//
// `uvEnv(binDir?)` / `npmEnv(binDir?)` 会把 `dirname(uv)` / `dirname(npm)`
// 前置到 PATH，保证包安装 / 脚本执行优先看到本地 runtime。
//
// ── uv tool 的目录约定（本轮改动） ────────────────────────────
//
// `uv tool install` 有专门的**工具入口脚本**目录与**工具存储**目录：
//   - `UV_TOOL_BIN_DIR` → 可执行脚本（shim）落点；
//   - `UV_TOOL_DIR`     → tool 的元数据 / 包内容存储。
//
// 上一版实现误把 `UV_INSTALL_DIR`（uv 自身二进制的安装位）当成了 tool
// 的落点，导致 `uv tool install` 用默认位置（`~/.local/bin`），而
// probe / isInstalled / executablePath 去 `codeRuntimeDir("python","bin")`
// 找，两头不一致 —— 表现为"install exit 0 但探测不到入口"。
//
// 现在统一到：
//   - `<runtime>/code/packages/uv/bin/`   —— UV_TOOL_BIN_DIR（共享，所有 tool 入口在此）
//   - `<runtime>/code/packages/uv/tools/` —— UV_TOOL_DIR（共享，tool 存储根）
//
// 两个目录都在 `codeRuntimePackageRoot("uv", …)` 之下。`uvImpl.rootFor`
// 返回 `tools` 目录 —— 比上一版返回 per-spec 空目录更合理，作为 `exec`
// 的默认 cwd 也有实际内容。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { stableConfig } from "$libs/store/stable.js";
import {
    PYPI_INDEX,
    PYTHON_BUILD_STANDALONE_MIRROR,
} from "$libs/toolspec/programmatic/python.js";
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
    /** 命中的可执行文件**绝对路径**。 */
    executablePath: string;
    /**
     * 命中的入口形态（供日志 / 上层提示）：
     *   - "explicit" → `executableMap[platform]` 命中；
     *   - "base"     → `spec.executable` 命中；
     *   - "suffix"   → Windows 后缀自动补齐命中；
     *   - "scan"     → 候选物理路径全 miss，通过 fast-glob 兜底命中；
     *                 此时 `hint` 会带上扫描命中的相对路径，供提示 / 归档。
     */
    via: "explicit" | "base" | "suffix" | "scan";
    /** 当 `via === "scan"` 时，记录命中的相对 root 路径（POSIX 表达）。 */
    scanRelPath?: string;
}

export interface PackageImpl {
    rootFor(spec: PackageSpec): string;

    /**
     * 只供**展示 / 日志**使用；**不要**拿它来判定"是否装成功"。
     * 判定必须走 `probe`（会按三级回退 + fast-glob）。
     */
    executablePath(spec: PackageSpec): string;

    /**
     * 快速、只读检查安装产物是否存在。
     *
     * 用于启动时清理 `_state.json` 中的失效记录：
     *   - **不**调用包管理器二进制；
     *   - **不**触发授权；
     *   - **不**做 fast-glob 全树扫描（启动阶段做这个代价太大）；
     *   - 失败时不抛错（由调用方保守保留记录）。
     *
     * 命中判定只走"根 / bin 两条物理路径"，与 `probe` 的**候选枚举**
     * 一致，从而保证"先 probe 后 isInstalled"之间不会出现"probe 死但
     * isInstalled 活"的反向偏差。
     */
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

function bareUvPackageName(pkg: string): string {
    return pkg.split("==")[0]!.split("@")[0]!;
}

function bareNpmPackageName(pkg: string): string {
    // `@scope/name@4` → `@scope/name`；`tsx@4` → `tsx`；
    // `@scope/name` → `@scope/name`；`tsx` → `tsx`。
    const at = pkg.lastIndexOf("@");
    return at > 0 ? pkg.slice(0, at) : pkg;
}

// ─────────────────────────────────────────────────────────────
// 入口候选解析（uv / npm 共用）
// ─────────────────────────────────────────────────────────────

/** Windows 下按优先级尝试的后缀列表（仅当未显式覆盖时使用）。 */
const WINDOWS_EXECUTABLE_SUFFIXES = [".cmd", ".ps1", ".bat"] as const;

type ExecutableVia = "explicit" | "base" | "suffix";

interface ExecutableCandidate {
    /** 用户书写的入口名（可能是 `foo`，也可能是 `bin/foo` / `bin\foo.cmd`）。 */
    name: string;
    via: ExecutableVia;
    /** `basename(name)`：用于 fast-glob 兜底时按文件名精确匹配。 */
    basename: string;
}

/**
 * 规范化用户声明的入口路径。
 *
 * 语义：
 *   - 输入被视为**相对 `root` 的 POSIX 路径**；
 *   - 反斜杠统一成 `/`（兼容 Windows 习惯写法）；
 *   - 去掉首尾空白与开头的 `/`；
 *   - 拒绝 `..` 段（路径穿越防御，与 schema 层保持双保险）；
 *   - 拒绝绝对路径（`C:\` / `\\\\server\\` / `/abs` 全部拒绝）。
 *
 * 返回 `null` = 非法，直接跳过。
 */
function normalizeExecutableName(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    const unified = trimmed.replace(/\\/g, "/");
    if (unified.startsWith("/")) return null;
    // Windows 盘符：`C:` / `C:\` / `C:/`
    if (/^[A-Za-z]:/.test(unified)) return null;

    const parts = unified.split("/").filter((s) => s.length > 0);
    if (parts.length === 0) return null;
    for (const part of parts) {
        if (part === "." || part === "..") return null;
    }
    return parts.join("/");
}

/**
 * 生成某 spec 在**当前平台**下的入口候选列表，按优先级排序。
 *
 * 规则：
 *   1. explicit  ：`spec.executableMap?.[process.platform]`（若存在）
 *   2. base      ：`spec.executable`
 *   3. suffix    ：Windows 下 `spec.executable + .cmd / .ps1 / .bat`
 *                  （**仅当第 1 步未命中时**；显式覆盖意味着"用户要的
 *                  就是这个文件名"，不再做后缀猜测）
 *
 * 每条候选都经过 `normalizeExecutableName`，得到相对 root 的 POSIX 路径；
 * `basename` 单独导出，供 fast-glob 兜底按文件名匹配。
 *
 * Linux / macOS 不加后缀：POSIX 不会自动补后缀；即使 `foo.sh` 存在，
 * 直接调用 `foo` 才是正确入口。若确实要 `foo.sh`，用户必须在
 * `executableMap.linux` / `executableMap.darwin` 里显式声明。
 */
function executableCandidates(spec: PackageSpec): ExecutableCandidate[] {
    const out: ExecutableCandidate[] = [];
    const seen = new Set<string>();

    const push = (raw: string, via: ExecutableVia): void => {
        const normalized = normalizeExecutableName(raw);
        if (!normalized) return;
        // 去重：同一 POSIX 规范化路径只保留优先级高的一次。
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
        // 只在**未显式声明 Windows 入口**时猜后缀；
        // 用户既然显式写了 `.cmd` / `.ps1` / `.bat`，就不要自作主张。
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

/**
 * 为一个候选生成**物理路径候选**（相对 root 的**相对**路径列表）。
 *
 * 语义（按顺序、优先 root 根、再退 `bin/`）：
 *
 *   - 候选名**含目录**（`bin/foo`）：
 *       只产出一条 `bin/foo`（不再强行补 `bin/`；用户已表达目录）。
 *
 *   - 候选名**不含目录**（`foo`）：
 *       ① `foo`             （root 根下）
 *       ② `bin/foo`         （历史 / uv-on-linux 落点）
 *
 * 这两条都不命中时，`probe` 会进入 fast-glob 兜底。
 *
 * 注：把"是否含目录"作为判断依据，正是"用户显式写了路径就尊重，
 * 没写就猜"的落地方式。这样：
 *   - 用户配置 `executable: "bin/my-websearch"` → 只查 `<root>/bin/my-websearch*`；
 *   - 用户配置 `executable: "my-websearch"`    → 先查 `<root>/my-websearch*`，
 *     再查 `<root>/bin/my-websearch*`；
 *   - 用户配置 `executableMap.win32: "bin\\my-websearch.cmd"` → 只查
 *     `<root>/bin/my-websearch.cmd`。
 */
function physicalRelCandidates(candidate: ExecutableCandidate): string[] {
    const hasDir = candidate.name.includes("/");
    if (hasDir) return [candidate.name];
    return [candidate.name, `bin/${candidate.name}`];
}

/**
 * 校验路径仍在 root 之下（拒绝 symbol link 逃逸 / join 尾部 `../`）。
 */
function isUnder(root: string, path: string): boolean {
    const rel = relative(root, path);
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return false;
    return rel.split(sep)[0] !== "..";
}

// ─────────────────────────────────────────────────────────────
// fast-glob 兜底扫描
// ─────────────────────────────────────────────────────────────

/**
 * 兜底扫描时跳过的目录名集合。
 *
 * 目的：spawn 真实入口文件，而入口文件永远**不会**出现在这些目录里：
 *   - `node_modules` / `vendor`  —— 依赖树；
 *   - `src` / `lib` / `dist` / `build` / `out` / `out-tsc` —— 源码 / 构建产物；
 *   - `test` / `tests` / `__tests__` / `spec` / `__mocks__` —— 测试；
 *   - `.git` / `.svn` / `.hg` / `.github` / `.cache` / `.npm` —— 版本控制 / 缓存。
 *
 * 这些都是**广为人知**且低风险跳过项；不删任何可能承载入口的目录。
 */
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

/**
 * 从 `root` 起 fast-glob 扫描，按 `basename` 精确定位候选。
 *
 * 关键点：
 *   - `depth` 限制为 4：入口文件一般在不深于 2–3 层的位置；过深的结果
 *     大概率是包内脚本（例如 cli 内部工具），误选风险高。命中多个时
 *     取**层数最浅**的那个。
 *   - `ignore` 走"任意深度"模式（`*\*\/foo/**`）；fast-glob 的 `ignore` 是
 *     相对于 `cwd=root` 的，所以 `**\/node_modules/**` 即可命中所有层级。
 *   - 候选文件名用 `names` 精确匹配（不区分大小写**不**启用：Windows
 *     filesystem 本身不区分，但 fast-glob 的 pattern 区分；故对每个候选
 *     的 `basename` 单独扫一遍，不依赖大小写折叠）。
 *   - 返回结果**只接受**：`isFile()` 为 true、且 `isUnder(root, path)` 通过。
 *   - `order` 无所谓（命中多个时我们自己按相对深度排序）。
 *
 * @returns 命中的绝对路径（按相对深度升序排列）；空数组表示未命中。
 */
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
            // 不做 `supressErrors`：IO 异常需要被 try/catch 捕获并降级到 warn。
        });
    } catch (error) {
        Logger.warn(
            `[packages:scan] fast-glob 扫描失败（root=${root}）：${error instanceof Error ? error.message : String(error)
            }`,
        );
        return [];
    }

    // 二次防御：过滤掉 path 逃逸 / 非常规文件名。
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

    // 按相对深度升序（层数越浅越可能是真入口）。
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

/**
 * 给定 spec 与 `root`，按"候选 → 根 → bin → fast-glob"顺序解析入口。
 *
 * 供 `uvImpl` / `npmImpl` 共用；`transformName` 用于给候选名补后缀
 * （uv 在 Windows 追加 `.exe`，npm 不追加）。
 *
 * `onWarn`：当候选 + 根 + bin 全部 miss、即将进入 fast-glob 前调用，
 * 由调用方打实例化的 warn（携带 manager 前缀）。
 */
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

    // 阶段 1：逐候选、逐物理路径（root → bin）。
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

    // 阶段 2：全部 miss → 打 warn（携带 root 与候选清单），进入 fast-glob。
    const tried = candidates
        .map((c) => `[${c.via}] ${c.name}`)
        .join(", ");
    onWarn(
        `[packages] spec=${spec.id} 在 root=${root} 下未命中候选入口 ` +
        `(${tried})；进入 fast-glob 兜底扫描。`,
    );

    // 阶段 3：fast-glob 兜底。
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

/**
 * `isInstalled` 的共用实现：只走"根 → bin"两条物理路径，不做 fast-glob。
 */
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

/**
 * uv tool 的**入口脚本**落点（共享目录，所有 uv tool 放一起）。
 *
 * 与 `UV_INSTALL_DIR` 的差异 —— **这是核心修复点**：
 *   - `UV_INSTALL_DIR` 是 `uv` 自身二进制的安装位置（`uv self update` 用），
 *     `uv tool install` 完全不读它；
 *   - `uv tool install` 真正读取的是 `UV_TOOL_BIN_DIR`（脚本落点）与
 *     `UV_TOOL_DIR`（tool 元数据 / 源数据存储）；
 *   - 因为老实现只设了 `UV_INSTALL_DIR`，`uv tool install` 用了 uv 默认
 *     位置（Linux/macOS 为 `~/.local/bin`，Windows 为 `%APPDATA%\uv\...`），
 *     而 `probe / isInstalled / executablePath` 都去 `codeRuntimeDir("python", "bin")`
 *     找，两头不一致 → 报"安装完成但探测不到入口"。
 *
 * 目录约定（都在 `codeRuntimePackageRoot("uv", …)` 之下）：
 *   - `<runtime>/code/packages/uv/bin/`   —— UV_TOOL_BIN_DIR（所有 tool 入口）
 *   - `<runtime>/code/packages/uv/tools/` —— UV_TOOL_DIR（tool 存储根）
 *
 * 说明：这两个 id 段（`bin` / `tools`）是**约定俗成的保留名**。
 * `codeRuntimePackageRoot("uv", id)` 允许通用 id（`ID_PATTERN` 为
 * `^[a-z0-9][a-z0-9._-]*$`，两者都匹配）。理论上与用户 `spec.id`
 * = `bin` / `tools` 有极小概率冲突 —— 冲突后果仅是那个 spec 的
 * `rootFor` cwd 与共享目录重合，不影响安装/探测（因为安装/探测都
 * 只看 `UV_TOOL_BIN_DIR`）。
 */
function uvToolBinDir(): string {
    return codeRuntimePackageRoot("uv", "bin");
}

function uvToolStoreDir(): string {
    return codeRuntimePackageRoot("uv", "tools");
}

function uvEnv(binDir?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (binDir) prependPath(env, binDir);

    // uv 自身位置：portable uv 不需要 self-manage，保留以兼容旧有路径 /
    // 其它 uv 子命令（例如 `uv python pin` 之类的边角场景）。
    env.UV_INSTALL_DIR = codeRuntimeDir("python", "bin");

    // ⚠️ 关键：`uv tool install` 读这两个变量，不读 `UV_INSTALL_DIR`。
    // 两者必须与 probe / isInstalled / executablePath 使用同一路径，
    // 否则会出现"install exit 0，但 probe 找不到入口"。
    env.UV_TOOL_BIN_DIR = uvToolBinDir();
    env.UV_TOOL_DIR = uvToolStoreDir();

    env.UV_PYTHON_INSTALL_DIR = codeRuntimePythonInterpretersDir();
    env.UV_CACHE_DIR = codeRuntimeUvCacheDir();

    if (stableConfig().get("isChina")) {
        const mirror = firstNonEmpty(PYTHON_BUILD_STANDALONE_MIRROR.china);
        if (mirror) env.UV_PYTHON_INSTALL_MIRROR = mirror;
        const index = firstNonEmpty(PYPI_INDEX.china);
        if (index) {
            env.UV_DEFAULT_INDEX = index;
            env.UV_INDEX_URL = index;
        }
    }
    return env;
}

function npmEnv(binDir?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (binDir) prependPath(env, binDir);

    env.npm_config_audit = "false";
    env.npm_config_fund = "false";
    env.npm_config_progress = "false";
    const reg = process.env.npm_config_registry;
    if (reg && reg.trim()) env.npm_config_registry = reg.trim();
    return env;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

// ─────────────────────────────────────────────────────────────
// uv 专用辅助
// ─────────────────────────────────────────────────────────────

/**
 * 解析 `uv tool list` 的输出。
 *
 * 主包行形如（各版本一致）：
 *   `<name> v<semver>[ optional-tail]`
 * 之后缩进的 `- <executable>` 是入口清单 —— 我们**不**需要它。
 *
 * 正则设计：
 *   - `^(\S+)\s+`           —— 捕获包名；
 *   - `v?(\S+)`             —— 版本号；容忍有/无 `v` 前缀；
 *   - `(?:\s+.*)?$`         —— **容忍尾随注解**（未来 uv 可能输出
 *                              `(from git+https://...)` 之类，不破坏现有
 *                              版本号提取）。
 *
 * 跳过条件：空行、以 `-`（入口清单）或 ` `（缩进块）开头。
 * 这类行的语义都是"附属信息"，不承载"包名 + 版本"主数据。
 */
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

/**
 * uv 的入口名字变换：在 Windows 上补 `.exe`（uv 安装的 CLI 在 Windows
 * 上永远是 `<name>.exe`）；其它平台不变。
 *
 * 作用对象是**已经规范化后的 POSIX 相对路径**（可能含 `bin/`）。
 */
function uvTransformName(rel: string): string {
    if (process.platform !== "win32") return rel;
    return rel.toLowerCase().endsWith(".exe") ? rel : `${rel}.exe`;
}

/**
 * 用 uv 的候选栈探测一个 spec。
 *
 * 关键路径来源：
 *   - `root` = `uvToolBinDir()`，即 `uvEnv` 里传给 `UV_TOOL_BIN_DIR` 的
 *     同一个目录 —— 保证"装哪里就探哪里"，不再有位置漂移。
 *
 * 候选顺序（越明确越优先）：
 *   1. `spec.executableMap[platform]`
 *   2. `spec.executable`
 *   3. Windows 后缀补齐（`.cmd/.ps1/.bat`，仅在未显式声明时）
 * 及物理路径（根 → bin）；都 miss 走 fast-glob 兜底。
 */
async function probeUvForSpec(
    spec: PackageSpec,
    entries: Map<string, { version?: string }>,
): Promise<ProbeResult | null> {
    const bare = bareUvPackageName(spec.package);
    const entry = entries.get(bare) ?? entries.get(spec.package);
    if (!entry) return null;

    // uv tool 的 bin 目录 —— 与 `uvEnv` 里的 `UV_TOOL_BIN_DIR` 严格一致。
    const root = uvToolBinDir();

    const result = await resolveExecutableAcrossRootAndBin(
        spec,
        root,
        uvTransformName,
        (message) =>
            Logger.warn(
                `[packages:uv] ${message}`,
            ),
    );
    if (!result) return null;

    return {
        version: entry.version,
        executablePath: result.executablePath,
        via: result.via,
        ...(result.scanRelPath ? { scanRelPath: result.scanRelPath } : {}),
    };
}

const uvImpl: PackageImpl = {
    /**
     * `exec` 的默认 `cwd`：共享的 `UV_TOOL_DIR`（tool 存储根）。
     *
     * 上一版返回 per-spec 目录（`codeRuntimePackageRoot("uv", spec.id)`），
     * 但 uv 从不往那里写东西 → 空目录，作为子进程 cwd 毫无意义。
     * 改为共享存储目录：既有真实内容、又对所有 uv spec 一致，也便于
     * 用户通过日志定位。
     *
     * 需要特定 cwd 的调用方请使用 `exec(id, { cwd })`。
     */
    rootFor: () => uvToolStoreDir(),

    /**
     * 仅用于展示 / 日志；判定成功请用 `probe`。
     * 保守返回"基础入口"（Windows 补 `.exe`），不代表实际存在的路径。
     *
     * base 目录必须是 `uvToolBinDir()` —— 与 `UV_TOOL_BIN_DIR` 保持一致。
     */
    executablePath(spec) {
        const name =
            spec.executableMap?.[process.platform]?.trim() ||
            spec.executable;
        const fileName = uvTransformName(name.replace(/\\/g, "/"));
        return join(uvToolBinDir(), fileName);
    },

    /**
     * 启动清理用：只看"候选链里是否有一个真实文件"。
     * 与 `probe` 的候选枚举保持一致（根 / bin 两条路径），
     * **不**跑 `uv tool list`（runtime 未就绪时它只会失败），
     * **不**做 fast-glob（启动期代价太大）。
     *
     * base 目录必须是 `uvToolBinDir()` —— 与 `UV_TOOL_BIN_DIR` 保持一致。
     */
    async isInstalled(spec) {
        return checkInstalledAcrossRootAndBin(
            spec,
            uvToolBinDir(),
            uvTransformName,
        );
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
        // 预创建 `UV_TOOL_BIN_DIR` 与 `UV_TOOL_DIR`。
        // `uv tool install` 通常自己会创建，但显式 mkdir 覆盖"bin 目录
        // 尚不存在"的边缘场景；幂等、无副作用。
        await fs.mkdir(uvToolBinDir(), { recursive: true });
        await fs.mkdir(uvToolStoreDir(), { recursive: true });
        onProgress?.({
            phase: "installing",
            message: `正在执行 uv tool install ${spec.package}…`,
            progress: 25,
        });
        // `--force`：遇到"uv 记录里说装了，但入口丢了" / "换 spec（version
        // 变化）" 等场景时能覆盖重装。
        //
        // 注：这一步只在 `probe` 未命中（确实需要装）时执行；正常已就绪
        // 的路径在 `manager.ts` 的 `probe` 短路就返回了，不会进入 install。
        // 所以 `--force` 不引入"每次 ensure 都重新下载"的副作用。
        const result = await runCommand({
            executable: uv,
            args: ["tool", "install", "--force", spec.package],
            cwd: process.cwd(),
            env: uvEnv(dirname(uv)),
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

/** 保留给外部可能的使用方（`ensure.ts` 未使用，但语义仍是"npm 下的入口绝对路径"）。 */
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
        // npm 侧的入口名不追加后缀（Windows 后缀由候选枚举里的 `.cmd` 等承担）。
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

            // 关键修复点：不再硬编码 `join(root, "bin")`。
            // 统一走"候选根 → bin → fast-glob"的容错链。
            const hit = await resolveExecutableAcrossRootAndBin(
                spec,
                root,
                (rel) => rel, // npm 侧入口名不追加后缀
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
        const result = await runCommand({
            executable: npm,
            args: [
                "install",
                "-g",
                "--prefix",
                root,
                "--no-audit",
                "--no-fund",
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
// packages/main/src/libs/packages/types.ts
//
// 二级软件管理的纯类型 + 常量 + 轻量校验，不依赖 fs / electron / execa。
//
// 与 `libs/toolspec/types.ts` 的关系：
//   - 不复用 `ToolSpec`，因为它强绑“安装引擎 → 解压 → verify”的路径，
//     而这里的管理对象是“由 uv / npm 安装的软件”，其生命周期由目标包
//     管理器自己决定（install / uninstall / upgrade），我们只做编排；
//   - 只复用 `toolspec/variables.ts` 的 argv 展开与
//     `coderuntime/tools/utils/exec.ts` 的 `runCommand`（执行层），因为
//     “执行一次 argv 加 cwd + 超时”是两边的共同点。
//
// ── 关于 `executable` 的语义 ─────────────────────────────────────
//
// `executable` / `executableMap[*]` 在语义上是**可执行文件引用**，可以是：
//
//   - 裸文件名（`sequential-thinking`、`foo.exe`）；
//   - 相对于「包管理器安装根目录」的相对路径
//     （`bin/mcp-server-sequential-thinking`、`./bin/foo`、`a/b/c`）。
//
// 它**不是**绝对路径。绝对路径会让 spec 逃逸出“由包管理器管理”这一
// 契约（既无法 relocate，也无法在卸载时清理干净），因此被显式禁止。
//
// ── 关于 “文件名” 与 “转义” ─────────────────────────────────────
//
// 这些值最终会作为 argv 元素交给 `runCommand`（内部用 spawn / execFile
// 的 argv 数组模式），**不经过 shell**。因此：
//
//   - 不需要 shell 级转义；
//   - 空格、`$`、`*`、`!`、`@`、`~`、括号、Unicode 等字符都安全，
//     不应出现在禁止名单里 —— 否则会误杀合法软件名；
//   - 真正需要防的是：
//       a) 空字符串 / 仅空白；
//       b) 控制字符（U+0000–U+001F、U+007F）与 NUL；
//       c) 绝对路径 / Windows 盘符（`C:`）；
//       d) `..` 路径段（路径穿越）与 `.` / `..` 单独出现。
//
// 若将来确实存在“把 argv 拼成字符串再交给 shell”的场景，请**在
// 执行层**按平台规则转义（Unix: 单引号包裹 + `'\''`；Windows cmd:
// 双引号包裹 + `\"` + `%` → `%%`），而不是在本文件里通过收紧校验
// 来“预防”。校验是给数据把关用的，不是给 shell 做安全边界用的。

/** 已支持的包管理器。新增一个需同时补 implementation（见 manager/*.impl.ts）。 */
export const PACKAGE_MANAGER_IDS = ["uv", "npm"] as const;
export type PackageManagerId = (typeof PACKAGE_MANAGER_IDS)[number];

export type FuturePackageManagerId = never;

/**
 * 平台级入口覆盖（**可选**）。
 *
 * 语义与 `$libs/mcp/catalog/types.ts` 的 `CatalogLocalExecutableMap` 完全对齐：
 *   - 只覆盖“可执行文件引用”（裸文件名或相对路径，不带绝对路径）；
 *   - 未命中的平台回退到 `PackageSpec.executable`；
 *   - 再回退到“基础入口 + 平台后缀”启发式（见 `impl.ts`）。
 */
export type PackageExecutableMap = Partial<Record<NodeJS.Platform, string>>;

export interface PackageSpec {
    id: string;
    name?: string;
    manager: PackageManagerId;
    package: string;

    /**
     * 基础可执行文件引用（裸文件名，或相对于包管理器安装根的相对路径）。
     *
     * 允许：`sequential-thinking`、`bin/mcp-server-sequential-thinking`、
     *       `./bin/foo`、`a/b/c`、含空格 / 括号 / Unicode 的任意相对路径。
     * 禁止：绝对路径（`/bin/foo`、`\\server\share\foo`）、Windows 盘符
     *       （`C:\foo`）、`..` 路径段、`.` / `..` 单独出现、控制字符、
     *       首尾空白、空串。
     *
     * 与 `executableMap` 共存时：
     *   - `executableMap[process.platform]` 优先；
     *   - 未命中时回退到本字段；
     *   - 再回退到“基础 + 后缀”启发式（Windows 下）。
     */
    executable: string;

    /**
     * 平台级入口覆盖（**可选**）。
     *
     * 用途：某些 npm 包在 Windows 下会产出 `foo.ps1` 而不是 `foo.cmd`，
     * 或某些 uv 包在 Windows 下入口名带 `.exe`（虽然 uv 会自动加后缀，
     * 但极少数包会自定义）。**只写需要覆盖的平台**。
     *
     * 语义与 `PackageSpec.executable` 一致：裸文件名或相对路径。
     */
    executableMap?: PackageExecutableMap;

    argvTemplate?: string[];
    timeoutMs?: number;
    description?: string;
    managerPath?: string;
}

export interface PackageStateRecord {
    spec: PackageSpec;
    manager: PackageManagerId;
    package: string;
    lastEnsuredAt: number;
    version?: string;
    lastError?: string;
}

export type PackageStatus =
    | { status: "ready"; executablePath: string; version?: string }
    | { status: "installing" }
    | { status: "failed"; error: string };

export interface PackageExecOptions {
    argv?: string[];
    cwd?: string;
    timeoutMs?: number;
    env?: Record<string, string>;
    input?: Record<string, unknown>;
}

export interface PackageExecResult {
    exit_code: number;
    stdout: string;
    stderr: string;
    duration_ms: number;
    command: string;
    timed_out: boolean;
}

export interface PackageInstallProgress {
    phase: string;
    message: string;
    progress: number;
}

export type PackageProgressReporter = (progress: PackageInstallProgress) => void;

export function packageDisplayName(spec: PackageSpec): string {
    const name = spec.name?.trim();
    return name || spec.id;
}

export function normalizePackageSpec(spec: PackageSpec): PackageSpec {
    return {
        ...spec,
        name: spec.name?.trim() ?? "",
        description: spec.description ?? "",
    };
}

// ─── 校验 ───────────────────────────────────────────────────────────

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * 检查字符串是否包含控制字符（C0 控制字符 U+0000–U+001F 与 DEL U+007F）。
 *
 * 用字符码循环而不是正则是为了：
 *   - 避免 ESLint 的 `no-control-regex` 报警；
 *   - 语义更直白（不需要读者记忆 0x00–0x1F 与 0x7F 是什么）；
 *   - 提前返回，通常比正则更快。
 *
 * 注意：NUL（U+0000）也在其中 —— 它会被底层 syscall 截断，无法安全传递。
 */
function hasControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

/**
 * 校验一个“可执行文件引用”。
 *
 * 语义：裸文件名（`foo`、`foo.exe`），或相对于「包管理器安装根目录」
 * 的相对路径（`bin/foo`、`./bin/foo`、`a/b/c`）。
 *
 * 采用**黑名单**而非**白名单**：
 *   - 白名单会误杀合法路径（空格、括号、Unicode、`@`、`+`、`~` 等）；
 *   - 这些值最终以 argv 元素形式交给 spawn / execFile，不经过 shell，
 *     因此不需要 shell 级转义；
 *   - 真正危险的是：
 *       a) 空串 / 仅空白；
 *       b) 控制字符 / NUL；
 *       c) 绝对路径（`/…`、`\\…`）与 Windows 盘符（`C:…`）——
 *          会让 spec 逃逸出“由包管理器管理”的契约；
 *       d) `..` 路径段与单独出现的 `.` / `..` —— 路径穿越。
 */
function assertExecutableRef(
    value: unknown,
    origin: string,
    fieldPath: string,
): asserts value is string {
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(
            `${origin}: ${fieldPath} 必须是非空字符串（实际值: ${JSON.stringify(value)}）`,
        );
    }
    if (value !== value.trim()) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许首尾空白（实际值: ${JSON.stringify(value)}）`,
        );
    }
    if (hasControlChar(value)) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许控制字符（实际值: ${JSON.stringify(value)}）`,
        );
    }
    if (value === "." || value === "..") {
        throw new Error(
            `${origin}: ${fieldPath} 不能是 "." 或 ".."（避免路径穿越）`,
        );
    }
    // 绝对路径：Unix（/ 开头）与 Windows UNC（\\ 开头）
    if (value.startsWith("/") || value.startsWith("\\")) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许绝对路径（实际值: ${JSON.stringify(value)}）`,
        );
    }
    // Windows 盘符：`C:…`、`c:/…` 等。注意 `C:foo` 是“盘符相对路径”，
    // 语义含糊（依赖进程的当前目录），同样拒绝。
    if (/^[A-Za-z]:/.test(value)) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许含盘符的路径（实际值: ${JSON.stringify(value)}）`,
        );
    }
    // 任何位置出现 `..` 路径段都拒绝（路径穿越）。
    // 用 `[\\/]+` 兼容混合分隔符、连续分隔符。
    const segments = value.split(/[\\/]+/);
    if (segments.includes("..")) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许包含 ".." 路径段（实际值: ${JSON.stringify(value)}）`,
        );
    }
}

export function assertPackageSpec(
    raw: unknown,
    origin: string,
): asserts raw is PackageSpec {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`${origin}: 顶层必须是 object`);
    }
    const spec = raw as Record<string, unknown>;
    if (typeof spec.id !== "string" || !ID_PATTERN.test(spec.id)) {
        throw new Error(
            `${origin}: "id" 必须匹配 /^[a-z0-9][a-z0-9._-]*$/`,
        );
    }
    if (spec.name !== undefined && typeof spec.name !== "string") {
        throw new Error(`${origin}: "name" 必须是字符串（可为空）`);
    }
    if (
        typeof spec.manager !== "string" ||
        !(PACKAGE_MANAGER_IDS as readonly string[]).includes(spec.manager)
    ) {
        throw new Error(
            `${origin}: "manager" 必须是 ${PACKAGE_MANAGER_IDS.join(" | ")} 之一`,
        );
    }
    if (typeof spec.package !== "string" || !spec.package.trim()) {
        throw new Error(`${origin}: "package" 必须是非空字符串`);
    }
    assertExecutableRef(spec.executable, origin, `"executable"`);
    if (spec.executableMap !== undefined) {
        if (
            !spec.executableMap ||
            typeof spec.executableMap !== "object" ||
            Array.isArray(spec.executableMap)
        ) {
            throw new Error(`${origin}: "executableMap" 必须是对象`);
        }
        for (const [platform, name] of Object.entries(spec.executableMap)) {
            assertExecutableRef(
                name,
                origin,
                `"executableMap.${platform}"`,
            );
        }
    }
    if (spec.argvTemplate !== undefined) {
        if (
            !Array.isArray(spec.argvTemplate) ||
            !spec.argvTemplate.every((s) => typeof s === "string")
        ) {
            throw new Error(`${origin}: "argvTemplate" 必须是 string[]`);
        }
    }
    if (
        spec.timeoutMs !== undefined &&
        (typeof spec.timeoutMs !== "number" || spec.timeoutMs < 0)
    ) {
        throw new Error(`${origin}: "timeoutMs" 必须是非负数（0=不超时）`);
    }
    if (
        spec.description !== undefined &&
        typeof spec.description !== "string"
    ) {
        throw new Error(`${origin}: "description" 必须是字符串`);
    }
    if (
        spec.managerPath !== undefined &&
        (typeof spec.managerPath !== "string" || !spec.managerPath.trim())
    ) {
        throw new Error(`${origin}: "managerPath" 必须是非空字符串`);
    }
}
// packages/main/src/libs/packages/types.ts
//
// 二级软件管理的纯类型 + 常量 + 轻量校验，不依赖 fs / electron / execa。
//
// ── 本轮新增 ──────────────────────────────────────────────
//
//   `PackageSpec.env` / `PackageSpec.envDeps` —— 依赖占位符机制：
//
//   - `env` 值可为占位符 `||<key>||`（如 `||browser||`）；`exec` 时会把它
//     合并进 `process.env` 传给子进程；ensure 完成阶段由 `#finalizeEnv` 把
//     占位符解析为真实路径并写回（**持久化**到 `_state.json`）。
//   - `envDeps` 记录 env key → 依赖名（例如 `{ "BROWSER": "browser" }`），
//     管理服务维护；用户通常不需填写。作用是让「占位符解析后丢失信息」的
//     路径可以自愈：若目标路径已失效，可根据映射重新解析。
//
//   `PackageSpec.installArgs` —— 传给**包管理器安装命令**的额外参数。
//   与 `argvTemplate` 语义完全区别于：
//     - `installArgs`：安装期参数，只作用于 `uv tool install` / `npm install`；
//     - `argvTemplate`：运行期参数，写入最终 MCP transport 的 `args`，直接
//       传给 server 可执行文件本身。
//
// 详见 `packages/manager/deps/types.ts` 的说明。

/** 已支持的包管理器。新增一个需同时补 implementation（见 manager/*.impl.ts）。 */
export const PACKAGE_MANAGER_IDS = ["uv", "npm"] as const;
export type PackageManagerId = (typeof PACKAGE_MANAGER_IDS)[number];

export type FuturePackageManagerId = never;

/**
 * 平台级入口覆盖（**可选**）。
 *
 * 语义与 `$libs/mcp/catalog/types.ts` 的 `CatalogLocalExecutableMap` 对齐：
 *   - 只覆盖「可执行文件引用」（裸文件名或相对路径，不带绝对路径）；
 *   - 未命中的平台回退到 `PackageSpec.executable`；
 *   - 再回退到「基础入口 + 平台后缀」启发式（见 `impl.ts`）。
 */
export type PackageExecutableMap = Partial<Record<NodeJS.Platform, string>>;

export interface PackageSpec {
    id: string;
    name?: string;
    manager: PackageManagerId;
    package: string;

    /**
     * 基础可执行文件引用（裸文件名，或相对于包管理器安装根的相对路径）。
     */
    executable: string;

    /**
     * 平台级入口覆盖（**可选**）。
     */
    executableMap?: PackageExecutableMap;

    argvTemplate?: string[];

    /**
     * 传给**包管理器安装命令**的额外参数（string[]）。
     *
     * 用途示例：
     *   - uv：某些包（如 cadquery-mcp → cadquery-ocp）没有高版本 Python 的
     *     wheel；需要在 `uv tool install` 时指定兼容的 Python
     *     （`--python 3.12`）；
     *   - npm：绕过对等依赖冲突（`--legacy-peer-deps`）等。
     *
     * **与 `argvTemplate` 的区别**（易混淆，务必分清）：
     *   - `installArgs`：安装期参数，只影响 `uv tool install` / `npm install`；
     *   - `argvTemplate`：运行期参数，写入最终 MCP transport 的 `args`，
     *     直接传给可执行文件本身。
     *
     * 约定：
     *   - 保持为参数数组（不做 shell 解析、不拼接字符串）；
     *   - 不同 manager 接受的 flag 不同，由使用方自行保证正确性。
     */
    installArgs?: string[];

    timeoutMs?: number;
    description?: string;
    managerPath?: string;

    /**
     * ✨ 传递给 `exec` 子进程的额外环境变量。
     *
     * 值可以是：
     *   - 普通字符串（原样透传）；
     *   - 占位符 `||<key>||`（例如 `||browser||`）：ensure 完成阶段会被
     *     解析为真实路径并**持久化回本字段**。下次启动直接使用真实值。
     *
     * 合并顺序：`process.env` → `spec.env` → `exec(options.env)`，后者覆盖前者。
     */
    env?: Record<string, string>;

    /**
     * ✨ 占位符解析记录（`env` key → 依赖名，例如 `{ "BROWSER": "browser" }`）。
     *
     * 由 `PackageManager` 在 `#finalizeEnv` 时自动维护，用户通常**不需要**填写。
     * 作用是「占位符 → 路径」解析后，若路径失效（浏览器被删 / 被移动），
     * 能根据本映射触发重解析；没有本字段的绝对路径值被视为「用户手写」，
     * 不做任何改动。
     */
    envDeps?: Record<string, string>;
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
 */
function hasControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

/**
 * 校验一个「可执行文件引用」。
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
    if (value.startsWith("/") || value.startsWith("\\")) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许绝对路径（实际值: ${JSON.stringify(value)}）`,
        );
    }
    if (/^[A-Za-z]:/.test(value)) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许含盘符的路径（实际值: ${JSON.stringify(value)}）`,
        );
    }
    const segments = value.split(/[\\/]+/);
    if (segments.includes("..")) {
        throw new Error(
            `${origin}: ${fieldPath} 不允许包含 ".." 路径段（实际值: ${JSON.stringify(value)}）`,
        );
    }
}

/** 校验一个「string → string」的 map（`env` / `envDeps` 共用）。 */
function assertStringMap(
    raw: unknown,
    origin: string,
    fieldPath: string,
): asserts raw is Record<string, string> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`${origin}: ${fieldPath} 必须是对象`);
    }
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value !== "string") {
            throw new Error(
                `${origin}: ${fieldPath}.${key} 必须是字符串（实际值: ${JSON.stringify(value)}）`,
            );
        }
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
    // ✨ 安装期额外参数（uv / npm）。
    if (spec.installArgs !== undefined) {
        if (
            !Array.isArray(spec.installArgs) ||
            !spec.installArgs.every((s) => typeof s === "string")
        ) {
            throw new Error(`${origin}: "installArgs" 必须是 string[]`);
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
    // ✨ env / envDeps
    if (spec.env !== undefined) {
        assertStringMap(spec.env, origin, `"env"`);
    }
    if (spec.envDeps !== undefined) {
        assertStringMap(spec.envDeps, origin, `"envDeps"`);
    }
}
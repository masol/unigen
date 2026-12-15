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

/** 已支持的包管理器。新增一个需同时补 implementation（见 manager/*.impl.ts）。 */
export const PACKAGE_MANAGER_IDS = ["uv", "npm"] as const;
export type PackageManagerId = (typeof PACKAGE_MANAGER_IDS)[number];

export type FuturePackageManagerId = never;

/**
 * 平台级入口覆盖（**可选**）。
 *
 * 语义与 `$libs/mcp/catalog/types.ts` 的 `CatalogLocalExecutableMap` 完全对齐：
 *   - 只覆盖"可执行文件名"（不带路径）；
 *   - 未命中的平台回退到 `PackageSpec.executable`；
 *   - 再回退到"基础入口 + 平台后缀"启发式（见 `impl.ts`）。
 */
export type PackageExecutableMap = Partial<Record<NodeJS.Platform, string>>;

export interface PackageSpec {
    id: string;
    name?: string;
    manager: PackageManagerId;
    package: string;

    /**
     * 基础可执行文件名（不带路径，只允许安全字符）。
     *
     * 与 `executableMap` 共存时：
     *   - `executableMap[process.platform]` 优先；
     *   - 未命中时回退到本字段；
     *   - 再回退到"基础 + 后缀"启发式（Windows 下）。
     */
    executable: string;

    /**
     * 平台级入口覆盖（**可选**）。
     *
     * 用途：某些 npm 包在 Windows 下会产出 `foo.ps1` 而不是 `foo.cmd`，
     * 或某些 uv 包在 Windows 下入口名带 `.exe`（虽然 uv 会自动加后缀，
     * 但极少数包会自定义）。**只写需要覆盖的平台**。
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

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const EXECUTABLE_PATTERN = /^[A-Za-z0-9._+-]+$/;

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
    if (
        typeof spec.executable !== "string" ||
        !EXECUTABLE_PATTERN.test(spec.executable)
    ) {
        throw new Error(
            `${origin}: "executable" 必须是非空、只含安全字符的文件名`,
        );
    }
    if (spec.executableMap !== undefined) {
        if (
            !spec.executableMap ||
            typeof spec.executableMap !== "object" ||
            Array.isArray(spec.executableMap)
        ) {
            throw new Error(`${origin}: "executableMap" 必须是对象`);
        }
        for (const [platform, name] of Object.entries(spec.executableMap)) {
            if (typeof name !== "string" || !EXECUTABLE_PATTERN.test(name)) {
                throw new Error(
                    `${origin}: "executableMap.${platform}" 必须是非空、只含安全字符的文件名`,
                );
            }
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
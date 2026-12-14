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

/**
 * 未来扩展：podman / docker 等“容器型软件管理器”。
 *
 * 标注成 `never` 的联合项会被 TS 忽略（不会报错），但语义上告诉未来实现者
 * “这里预留了位置”。等真正实现时把它从 `never` 移除即可。
 */
export type FuturePackageManagerId = never;

/**
 * 单个软件包的安装定义。
 *
 * 新机制下，这份定义由依赖方在调用 `ensureWithSpec(spec)` 时直接提供；
 * 安装成功后会随状态一起持久化到 `_state.json`。
 *
 * 字段策略：
 *   - `id / manager / package / executable` 是安装、探测、启动的必需信息；
 *   - `name / description / argvTemplate / timeoutMs / managerPath` 是可选信息；
 *   - `name` 缺省时允许为空字符串，展示层可用 `packageDisplayName()` 回退到 id。
 *
 * 升级 spec 时行为：
 *   - `executable` / `argvTemplate` 改动立即生效（用于启动时构造 argv）；
 *   - `package` 字段改动**不会**触发自动迁移，需要显式 `uninstall` 后 `ensure`；
 *     这一点在设计上是刻意的 —— 避免“改了包名就把旧版本留在磁盘上”的隐性泄漏。
 */
export interface PackageSpec {
    /** 稳定 id；必须匹配 `/^[a-z0-9][a-z0-9._-]*$/`。 */
    id: string;

    /**
     * 人类可读名，仅用于 UI / 日志。
     *
     * 允许缺省。缺省时持久化为空字符串；展示时建议使用
     * `packageDisplayName(spec)` 回退到 `id`。
     */
    name?: string;

    /** 包管理器；决定 install / uninstall / list 的具体命令。 */
    manager: PackageManagerId;

    /**
     * 传给 `manager install <package>` 的包名 / spec 字符串。
     *
     * - uv：`jq` / `ruff==0.5.0` 等；
     * - npm：`@scope/name` / `tsx@4` 等。
     *
     * 语义上限定为 **CLI 工具**（非 library）；`ensure` 完成后应能
     * 探测到 `executable`。
     */
    package: string;

    /**
     * 安装后用于启动的可执行文件名（不带路径）。
     *
     * 由管理器负责解析为 `<pkgRoot>/bin/<executable>` 之类的绝对路径。
     * 注意：**不是**绝对路径；用户不应能通过它指向包根之外。
     */
    executable: string;

    /**
     * 给 MCP 启动的默认参数（可含 `${input.NAME}` 占位符；`input` 由
     * `packages.exec` 的 `input` 参数传入）。
     *
     * 允许为空数组；MCP 也可以通过 `packages.exec` 覆盖/追加。
     */
    argvTemplate?: string[];

    /**
     * 默认执行超时（毫秒）。常驻型服务（如 `podman system service`）应设为 0，
     * 表示“不因为超时被杀”；短命工具使用默认 60_000。
     */
    timeoutMs?: number;

    /**
     * 供 MCP `initialize` 时暴露给模型的提示（可选）。
     * 不写死在这里的，就由 MCP 自己维护；此字段只作为“软件介绍”。
     */
    description?: string;

    /**
     * 允许覆盖的包管理器二进制路径；一般留空。
     * 用于“项目私有 uv”这类场景；不允许指向非可执行文件（运行前会 stat）。
     */
    managerPath?: string;
}

/**
 * 运行时状态记录。
 *
 * `spec` 是完整安装定义，随 `ensureWithSpec(spec)` 成功落盘；启动时
 * 以这份记录恢复“已安装软件清单”，并用 `isInstalled()` 校验安装产物
 * 是否仍然存在。
 *
 * `manager` / `package` 保留为冗余字段，方便 UI / 排障直接读取，也兼容
 * 既有调用方。它们始终与 `spec.manager` / `spec.package` 保持一致。
 */
export interface PackageStateRecord {
    spec: PackageSpec;
    manager: PackageManagerId;
    package: string;
    /** 最近一次 ensure 成功的时间（毫秒）；0 表示未成功。 */
    lastEnsuredAt: number;
    /** 最近一次已知的版本字符串。 */
    version?: string;
    /** 最近一次失败的错误摘要；成功后清空。 */
    lastError?: string;
}

/**
 * `packages.ensure` / `packages.resolve` 的返回值。
 *
 * 用 discriminated union 让调用方（MCP）根据 `status` 决定后续分支：
 *   - `ready`      ：可以直接用 `executablePath` 启动；
 *   - `installing` ：给并发的 `ensure` 场景用（不应出现在 `ensure` 返回值）；
 *   - `failed`     ：附带人类可读的 `error`（已翻译，不是抛出）。
 */
export type PackageStatus =
    | { status: "ready"; executablePath: string; version?: string }
    | { status: "installing" }
    | { status: "failed"; error: string };

/** `packages.exec` 的输入。 */
export interface PackageExecOptions {
    /** 覆盖默认 argv（不合并 template；完全替换）。 */
    argv?: string[];
    /** 覆盖默认 cwd（缺省 = 包根）。 */
    cwd?: string;
    /** 覆盖默认 timeout；0 表示不超时（常驻服务慎用）。 */
    timeoutMs?: number;
    /** 额外环境变量。 */
    env?: Record<string, string>;
    /** 传给模板的 input（用于 `${input.NAME}`）。 */
    input?: Record<string, unknown>;
}

/** `packages.exec` 的输出（复用 `coderuntime` 的执行结果形态）。 */
export interface PackageExecResult {
    exit_code: number;
    stdout: string;
    stderr: string;
    duration_ms: number;
    command: string;
    timed_out: boolean;
}

/** 安装过程中向 task-progress 汇报的进度快照。 */
export interface PackageInstallProgress {
    phase: string;
    message: string;
    progress: number;
}

/** 安装器可选的进度回调；由 manager 层桥接到 task-progress。 */
export type PackageProgressReporter = (progress: PackageInstallProgress) => void;

/**
 * 展示名：优先使用 spec.name；缺省时回退到 spec.id。
 *
 * `name` 现在允许为空字符串（兼容 MCP 直接安装时未提供展示信息），
 * 但 UI / 日志不应出现空白名称，因此统一通过本函数取展示名。
 */
export function packageDisplayName(spec: PackageSpec): string {
    const name = spec.name?.trim();
    return name || spec.id;
}

/**
 * 规范化 spec：
 *   - `name` 缺省 → `""`；
 *   - `description` 缺省 → `""`。
 *
 * 这样持久化到 `_state.json` 的 spec 字段形态稳定，code.js / UI 读取时
 * 不需要处理 `undefined`。展示层仍应使用 `packageDisplayName()`，以便
 * 在 name 为空时回退 id。
 */
export function normalizePackageSpec(spec: PackageSpec): PackageSpec {
    return {
        ...spec,
        name: spec.name?.trim() ?? "",
        description: spec.description ?? "",
    };
}

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * 运行时校验 spec。
 *
 * 主要用于：
 *   - `ensureWithSpec()` / `resolveWithSpec()` / `uninstallWithSpec()`
 *     的入口防御（调用方可能是 JS / MCP，不一定经过 TS 编译期检查）；
 *   - `_state.json` 加载时校验持久化记录。
 */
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
        !/^[A-Za-z0-9._-]+$/.test(spec.executable)
    ) {
        throw new Error(
            `${origin}: "executable" 必须是非空、只含安全字符的文件名`,
        );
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
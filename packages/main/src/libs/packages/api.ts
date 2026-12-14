// packages/main/src/libs/packages/api.ts
//
// 二级软件包服务的公开接口（纯类型）。
//
// 真实实现由启动编排实例化，并通过 `appLife.setPackages(...)` 注入；
// 其它模块只依赖 `appLife.packages`，不再直接 import 包管理实现或
// 模块级单例函数。
//
// 新机制下，安装入口是 `ensureWithSpec(spec)`；成功后完整 spec 会被
// 持久化。`listStatus` / `snapshot` / `listSpecs` 均基于持久化记录。

import type {
    PackageExecOptions,
    PackageExecResult,
    PackageSpec,
    PackageStateRecord,
    PackageStatus,
} from "./types.js";

export interface PackageStatusRow {
    spec: PackageSpec;
    state?: PackageStateRecord;
    status: PackageStatus;
}

export interface PackageSnapshotRow {
    spec: PackageSpec;
    state?: PackageStateRecord;
}

/**
 * "当前正在安装"的快照行（供客户端初次挂载 / 重新挂载时拉基线）。
 *
 * 与 `PackageStatusRow` 的差异：
 *   - 只覆盖**进行中**的安装（成功 / 失败 / 取消后行会消失）；
 *   - 携带实时的 `phase / message / progress`，即便客户端错过了
 *     task-progress 的早期事件，也能显示当前进度。
 *
 * 客户端衔接方式（推荐）：
 *   1. 初次挂载 → `appLife.packages.listActiveInstalls()` 填充基线；
 *   2. 订阅 task-progress 通道（id 约定 `packages:<spec.id>`）→ 实时增量；
 *   3. 收到 `complete` / `fail` → 从本地状态中移除。
 */
export interface PackageActiveInstallRow {
    /** 与 `spec.id` 相同；作为与 task-progress 通道对齐的 id 片段。 */
    id: string;
    /** 完整 spec；安装的包名 / 管理器 / 目标 executable 都在里面。 */
    spec: PackageSpec;
    /** 当前 phase（如 `probing` / `installing` / `verifying`）。 */
    phase: string;
    /** 当前 message（人类可读）。 */
    message: string;
    /** 0–100 的相对进度。 */
    progress: number;
    /** 该安装的首次 emit 时间（epoch ms）。 */
    startedAt: number;
}

/**
 * 二级软件包服务契约。
 *
 * 所有方法都通过 `appLife.packages` 调用；实现内部保证 `init()` 幂等，
 * 调用方通常不需要手动初始化。
 */
export interface PackageService {
    /** 加载持久化状态；幂等。 */
    init(): Promise<void>;

    /** 重新从持久化状态加载，并清理失效安装记录。 */
    reload(): Promise<void>;

    /** 进程退出 / 测试清理：刷状态缓存。 */
    dispose(): Promise<void>;

    /**
     * 确保一个**已持久化**的 id 就绪。
     *
     * 未在 state 中的 id 会抛错；新包请用 `ensureWithSpec(spec)`。
     */
    ensure(id: string, signal?: AbortSignal): Promise<PackageStatus>;

    /** 探测一个已持久化的 id。 */
    resolve(id: string): Promise<PackageStatus>;

    exec(
        id: string,
        options?: PackageExecOptions,
    ): Promise<PackageExecResult>;

    uninstall(id: string): Promise<{ removed: boolean }>;

    /**
     * 内联 spec 安装（**不查外部 spec 表**）。
     *
     * 这是新机制下的唯一安装入口：
     *   - `spec` 由调用方提供，`id` 用于锁 + 缓存 key；
     *   - 成功后完整 spec 持久化到 `_state.json`；
     *   - 供 `$libs/mcp/ensure.ts` 的 `via: "manager"` 分支使用——
     *     catalog entry 是唯一真源。
     *
     * 进度通知：内部通过 task-progress（id = `packages:<spec.id>`）
     * 自动推送 `phase / message / progress`；与 `ensure(id)` 语义一致，
     * 调用方无需额外接入。
     */
    ensureWithSpec(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus>;

    resolveWithSpec(spec: PackageSpec): Promise<PackageStatus>;
    uninstallWithSpec(spec: PackageSpec): Promise<{ removed: boolean }>;

    /**
     * 列出已持久化的软件状态。
     *
     * `installedOnly: true` 时只返回当前 probe 为 ready 的行。
     */
    listStatus(options?: {
        installedOnly?: boolean;
        force?: boolean;
    }): Promise<PackageStatusRow[]>;

    /**
     * 当前**正在安装**的软件包基线。
     *
     * 客户端接入方式（推荐）：
     *   1. 初次挂载时调用本方法 → 填充当前进行中的行；
     *   2. 订阅 task-progress 通道，id 约定为 `packages:<spec.id>`；
     *   3. 收到 `complete` / `fail` 时移除对应行；（可选）也可以每次
     *      收到进度事件后重新调用一次本方法兜底（幂等、开销极小）。
     *
     * 返回值为只读快照（每行独立拷贝）；调用方修改不会影响内部状态。
     */
    listActiveInstalls(): Promise<PackageActiveInstallRow[]>;

    snapshot(): Promise<PackageSnapshotRow[]>;

    /** 已持久化的安装定义。 */
    listSpecs(): Promise<PackageSpec[]>;
    getSpec(id: string): Promise<PackageSpec | undefined>;
}
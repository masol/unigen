// packages/main/src/libs/packages/api.ts
//
// 二级软件包服务的公开接口（纯类型）。
//
// 真实实现由启动编排实例化，并通过 `appLife.setPackages(...)` 注入；
// 其它模块只依赖 `appLife.packages`，不再直接 import 包管理实现或
// 模块级单例函数。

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

export interface PackageInstallResult {
    id: string;
    status: PackageStatus;
}

/**
 * 二级软件包服务契约。
 *
 * 所有方法都通过 `appLife.packages` 调用；实现内部保证 `init()` 幂等，
 * 调用方通常不需要手动初始化。
 */
export interface PackageService {
    /** 加载状态与外部 spec；幂等。 */
    init(): Promise<void>;

    /** 强制重扫外部定义（UI「刷新定义」/ 上传 JSON 后）。 */
    reload(): Promise<void>;

    /** 进程退出 / 测试清理：刷状态缓存。 */
    dispose(): Promise<void>;

    ensure(id: string, signal?: AbortSignal): Promise<PackageStatus>;
    resolve(id: string): Promise<PackageStatus>;
    exec(
        id: string,
        options?: PackageExecOptions,
    ): Promise<PackageExecResult>;
    uninstall(id: string): Promise<{ removed: boolean }>;

    ensureWithSpec(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus>;
    resolveWithSpec(spec: PackageSpec): Promise<PackageStatus>;
    uninstallWithSpec(spec: PackageSpec): Promise<{ removed: boolean }>;

    listStatus(options?: {
        installedOnly?: boolean;
        force?: boolean;
    }): Promise<PackageStatusRow[]>;

    snapshot(): Promise<PackageSnapshotRow[]>;
    listSpecs(): Promise<PackageSpec[]>;
    getSpec(id: string): Promise<PackageSpec | undefined>;

    /** 校验用户上传的 JSON，落盘为外部 spec，然后立即 ensure 安装。 */
    installFromJson(json: string): Promise<PackageInstallResult>;
}
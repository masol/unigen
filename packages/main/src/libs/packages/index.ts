// packages/main/src/libs/packages/index.ts
//
// 对外类型入口。
//
// 本模块只导出 interface / type；不再导出单例、便捷函数或类。
// 运行期操作统一通过 `appLife.packages`（PackageService）完成。

export type {
    PackageActiveInstallRow,
    PackageInstallResult,
    PackageService,
    PackageSnapshotRow,
    PackageStatusRow
} from "./api.js";

export type {
    PackageExecOptions,
    PackageExecResult,
    PackageInstallProgress,
    PackageManagerId,
    PackageProgressReporter,
    PackageSpec,
    PackageStateRecord,
    PackageStatus
} from "./types.js";

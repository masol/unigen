import { BlueprintKind } from "$types/index.js";

/**
 * 导出标志位。全部 false 表示"仅打包项目模板本身"，
 * 不附带任何 prjdb 内容。
 */
export interface ExportFlags {
    entry: boolean;
    res: boolean;
    cap: boolean;
    metag: boolean;
}

/**
 * 单个写盘任务（collectJobs 产出的最小单元）。
 * - kind 用于日志/诊断；
 * - load / loadCode 为延迟求值（避免一次性把所有内容读进内存）。
 */
export interface WriteJob {
    kind: BlueprintKind | 'entry' | 'res';
    /** 绝对路径（targetPath 传入的 packageDir 之下） */
    filePath: string;
    /** 主内容 getter */
    load: () => string;
    /** 可选副文件（如 capa.code） */
    codePath?: string;
    loadCode?: () => string;
}

/**
 * runJob 写盘结果，仅用于汇总报告。
 */
export interface WriteResult {
    filePath: string;
    codePath?: string;
}
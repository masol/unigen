import type {
    PrologClause,
    PrologProofResult,
    PrologQueryOptions,
    PrologQueryResult,
    PrologValidationReport,
} from './types.js';

/**
 * SWI-Prolog 服务的主进程接口。
 *
 * 语义：实际 prolog 运行时**只**存在于 worker 中；本接口是主进程的
 * 代理。全局访问入口：`appLife.swipl`（见 `$libs/utils/tapable/applife.ts`）。
 */
export interface SwiplService {
    /**
     * 确保某 `basePath`（通常＝项目根目录）对应一个 Prolog 实例已就绪。
     * 幂等：同一 (basePath, instanceId) 重复调用，返回同一实例代理。
     *
     * 首次调用会加载该项目的项目级 pl 文件（如存在）。
     * 再次调用只是快速 return。
     */
    ensureSwipl(basePath: string, instanceId?: string): Promise<SwiplInstance>;

    /**
     * 释放指定实例（不关服务本身）。不存在则 no-op。
     */
    releaseSwipl(basePath: string, instanceId?: string): Promise<void>;

    /**
     * 关闭整个服务（释放全部 worker 和内层实例）。
     * 通常由 `appLife.beforeQuit` 钩子触发。
     */
    shutdown(): Promise<void>;
}

/**
 * 一个项目的 Swipl 实例代理。
 *
 * 所有方法均为 async（跨 worker 调用）。并发 `ensureSwipl` 拿到的是
 * 同一个 `SwiplInstance` 代理对象。
 */
export interface SwiplInstance {
    readonly basePath: string;
    readonly instanceId: string;

    /**
     * 重新加载项目级 pl 文件（如存在）。会覆盖当前内存的 clause 池。
     */
    loadProject(): Promise<void>;

    /**
     * 录入一条事实或规则。
     *
     * 流程：
     *  1. 写入 DB（TODO：预留钩子，实现留空）；
     *  2. 更新项目 pl 文件（`.../metadir/prolog/main.pl`）；
     *  3. 通知 worker 重载内存库。
     */
    assertClause(clause: PrologClause): Promise<void>;

    /**
     * 撤回一条事实/规则（按 id）。
     *
     * ⚠️ 仅对已在内存 clause 池中的 id 有精确效果；“来自老旧 pl 文件的
     * 初始 clause”须先经 `rebuildFrom` 完整框定。DB 接入后以 DB 为准。
     */
    retractClause(clauseId: string): Promise<void>;

    /**
     * 从给定 clause 列表**全量**重建：
     *  1. 以这些 clause 的 source 覆写项目 pl 文件；
     *  2. 通知 worker 全量重载。
     *
     * 通常由 DB 侧驱动（读取完整列表）。
     */
    rebuildFrom(clauses: readonly PrologClause[]): Promise<void>;

    /** 只读查询。 */
    query(query: string, options?: PrologQueryOptions): Promise<PrologQueryResult>;

    /** 验证知识库（语法 + 冲突信号裹好汇报，不做自动修复）。 */
    validate(): Promise<PrologValidationReport>;

    /** 生成查询的证明树（当前是低成本占位实现）。 */
    explain(query: string, options?: PrologQueryOptions): Promise<PrologProofResult>;
}
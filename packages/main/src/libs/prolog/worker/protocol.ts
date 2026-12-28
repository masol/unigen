import type {
    PrologProofResult,
    PrologQueryResult,
    PrologValidationReport,
} from '../types.js';

/**
 * master ↔ worker 之间的线协议（纯类型）。
 *
 * ⚠️ 必须是 `type` 而非 `interface`：threadsx 的 `expose()` 与 `spawn<T>()`
 * 约束依赖 `WorkerModule<any>` 的隐式索引签名判定，而 TS 只对
 * object-literal type alias 授予隐式索引签名，**不**对 interface 授予。
 */
export type SwiplWorkerProtocol = {
    /**
     * 首次为某 key 创建 swipl 实例。
     * - `mainPlSource` 是项目 pl 文件的完整文本内容；`null` 表示当前知识库为空。
     * - 若 key 实例已存在，no-op（幂等）。
     */
    ensureInstance(key: string, mainPlSource: string | null): Promise<void>;

    /**
     * 全量重建：用给定的 source 列表替换当前实例的 clause 池。
     */
    rebuildInstance(key: string, sources: readonly string[]): Promise<void>;

    query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult>;

    /**
     * 校验 clause 源。
     *
     * - **不传 `sources`**：按 worker 内存中的 `inst.sources` 校验（当前 pool）。
     * - **传 `sources`**：先装入给定源（等价于替换 `inst.sources`），再校验
     *   —— 用于 `assertClauses` 的候选状态验证（一次性完成「清空+加载候选+
     *   捕获加载失败+收集 warning」，避免先 rebuild 再 validate 的双重加载，
     *   并让语法/加载错误统一进入 `issues` 通道）。
     */
    validate(
        key: string,
        sources?: readonly string[],
    ): Promise<PrologValidationReport>;

    explain(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologProofResult>;

    /** 释放指定实例。 */
    releaseInstance(key: string): Promise<void>;

    /** 释放整个 worker 内的资源（worker 自身由 master 侧 `Thread.terminate` 关闭）。 */
    shutdown(): Promise<void>;
};

/** worker 侧接受的查询选项子集（序列化安全：只保留纯值）。 */
export type SwiplWorkerQueryOptions = {
    readonly maxSolutions?: number;
    readonly once?: boolean;
};
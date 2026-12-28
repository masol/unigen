import type { PrologQueryResult } from '../types.js';

/**
 * master ↔ worker 之间的线协议（纯类型）。
 *
 * ⚠️ 必须是 `type` 而非 `interface`：threadsx 的 `expose()` 与 `spawn<T>()`
 * 约束依赖 `WorkerModule<any>` 的隐式索引签名判定，而 TS 只对
 * object-literal type alias 授予隐式索引签名，**不**对 interface 授予。
 *
 * worker 职责：「加载 .pl 源文本 + 执行 query + 会话级动态子句维护」。
 * 动态层（assertz/retract 的子句）只活在 worker 实例里：
 * rebuildInstance（文件重载）会将其全部清空。
 */
export type SwiplWorkerProtocol = {
    /**
     * 首次为某 key 创建 swipl 实例。
     * - `source` 是 .pl 文件的完整文本；`null` 表示空知识库。
     * - 若 key 实例已存在，no-op（幂等）。
     */
    ensureInstance(key: string, source: string | null): Promise<void>;

    /**
     * 全量替换：用给定的 source 列表替换当前实例的 user 模块
     * （动态子句层随之清空）。
     */
    rebuildInstance(key: string, sources: readonly string[]): Promise<void>;

    query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult>;

    /**
     * 向 user 模块逐条 assertz 一组子句（会话级动态层）。
     * 某条失败时抛错（错误信息含该子句原文），此前已成功的保留。
     * 返回成功 assertz 的子句数。
     */
    assertClauses(key: string, clauses: readonly string[]): Promise<number>;

    /**
     * 按子句模式从 user 模块 retract 所有匹配子句（模式中的变量是通配符）。
     * 目标不存在视为 no-op；返回实际删除的子句总数。
     */
    retractClauses(key: string, targets: readonly string[]): Promise<number>;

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
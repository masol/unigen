/**
 * Prolog 查询类型。
 *
 * ⚠️ 本文件同时被主进程与 worker 引用，因此仅允许纯类型声明与
 * `import type`，不得引入任何运行时模块。
 *
 * 模型：真相源是 LLM 维护的 .pl 文件（文件路径即实例身份）；
 * 另有会话级动态子句层（assertz/retract），文件重载时被清空。
 */

/** 一次查询返回的单个解。 */
export interface PrologSolution {
    /** 变量名 → 已序列化的绑定值（字符串化）。 */
    readonly bindings: Readonly<Record<string, string>>;
}

export interface PrologQueryResult {
    readonly solutions: readonly PrologSolution[];
    /** 若为 true，表示还有更多解被 maxSolutions 截断。 */
    readonly truncated: boolean;
}

export interface PrologQueryOptions {
    /** 只取首个解后停止。 */
    readonly once?: boolean;
    /** 最大返回解数量；不推荐设过大（会在内存中堆积）。 */
    readonly maxSolutions?: number;
    /**
     * 查询超时（毫秒）。
     *
     * ⚠️ 当前 manager 侧实际使用的是 `SwiplManagerOptions.rpcTimeoutMs`，
     *    本字段尚未接线。保留它是因为查询级 timeout 是合理的诉求。
     */
    readonly timeoutMs?: number;
    /**
     * 查询前强制从磁盘重新加载一次 .pl 文件（默认 false）。
     *
     * 正常用途：清空动态子句层（assertClauses 注入的内容），回到纯文件状态。
     * 文件内容一变本来就会自动重载，因此平时不需要手动强制。
     */
    readonly forceReload?: boolean;
}
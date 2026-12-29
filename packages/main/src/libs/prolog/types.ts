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
     * 查询超时（毫秒）；缺省不设超时。
     *
     * swipl-wasm 构建不含 library(time)，call_with_time_limit/2 不可用；
     * 因此这里按毫秒估算推理步数上限，由 Prolog 层的
     * call_with_inference_limit/3 触发中断（转成工具错误返回），而不是卡死
     * worker 线程——worker 一旦卡住，同实例的后续所有操作都会排在它后面
     * 永远等不到。
     *
     * 注意：这是推理步数保底，不是精确墙钟超时。RPC 层还有
     * `SwiplManagerOptions.rpcTimeoutMs`（默认 60s）兜底，但那是通道超时、
     * 不中断 worker 执行，二者互补而非替代。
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
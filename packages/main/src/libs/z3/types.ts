export type Z3Status = 'sat' | 'unsat' | 'unknown' | 'error';

export interface Z3CheckOptions {
    /** 本次执行超时（毫秒）。缺省 30000；文件内 (set-option :timeout ...) 会覆盖此值。 */
    timeoutMs?: number;
}

export interface Z3CheckResult {
    /**
     * 最终求解状态。脚本含多个 (check-sat) 时取最后一条结果；
     * 任何 (error "...") 均视为 error（即使其后仍有结果行）。
     */
    status: Z3Status;
    /** SMT-LIB2 脚本的输出文本（check-sat 结果、model、unsat-core、error 等）。 */
    output: string;
    /**
     * 执行层错误（文件读取失败、wasm 初始化/调用异常等）；正常为空串。
     * 脚本自身的 (error ...) 不写在这里，而是出现在 output 里——
     * status=error 且本字段为空串时，去 output 里找原因。
     */
    error: string;
    durationMs: number;
}
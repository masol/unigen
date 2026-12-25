/**
 * Prolog 归一化数据与查询类型。
 *
 * ⚠️ 本文件同时被主进程与 worker 引用，因此**仅允许**纯类型声明与
 * `import type`，不得引入任何运行时模块。
 */

/** 一条 Prolog 知识库条目：事实或规则。 */
export type PrologClauseKind = 'fact' | 'rule';

export interface PrologClause {
    /** 稳定 id，由上层（DB）分配；用于 retract 与引用。 */
    readonly id: string;
    readonly kind: PrologClauseKind;
    /** 形如 `parent/2` 的 functor/arity 字符串；仅用于展示与检索。 */
    readonly functor: string;
    readonly arity: number;
    /**
     * 完整 prolog 源码（**含句尾句号**）。
     * 例如：
     *  - `parent(alice, bob).`
     *  - `ancestor(X, Y) :- parent(X, Y).`
     */
    readonly source: string;
    /** 自然语言语义描述；用于混合检索/重排（“归一表”侧）。 */
    readonly description?: string;
    /** 上层自由元信息，不参与 prolog 语义。 */
    readonly meta?: Readonly<Record<string, unknown>>;
}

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
    /** 最大返回解数量；不推荐设过大（会底在内存中）。 */
    readonly maxSolutions?: number;
    /**
     * 查询超时（毫秒）。由主进程侧使用 `p-timeout` 包装 worker 调用实现；
     * **不会传到 worker 内部**（prolog 的执行是同步 CPU-bound 的）。
     */
    readonly timeoutMs?: number;
}

export type PrologValidationSeverity = 'error' | 'warning';

export interface PrologValidationIssue {
    readonly severity: PrologValidationSeverity;
    readonly message: string;
    readonly clauseId?: string;
    readonly source?: string;
}

export interface PrologValidationReport {
    readonly ok: boolean;
    readonly issues: readonly PrologValidationIssue[];
}

export interface PrologProofNode {
    readonly functor: string;
    readonly arity: number;
    readonly args: readonly string[];
    readonly children?: readonly PrologProofNode[];
}

export interface PrologProofSolution {
    readonly bindings: Readonly<Record<string, string>>;
    readonly tree: PrologProofNode;
}

export interface PrologProofResult {
    readonly solutions: readonly PrologProofSolution[];
    readonly truncated: boolean;
}
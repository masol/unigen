/**
 * Prolog 归一化数据与查询类型。
 *
 * ⚠️ 本文件同时被主进程与 worker 引用，因此**仅允许**纯类型声明与
 * `import type`，不得引入任何运行时模块。
 */

/** 一条 Prolog 知识库条目：事实或规则。 */
export type PrologClauseKind = 'fact' | 'rule';

/**
 * 一条 Prolog 知识库条目。
 *
 * - 事实（`fact`）：`head` 即完整事实；`body` 为空。
 * - 规则（`rule`）：`head` 是头部，`body` 是规则体。
 *
 * ## 身份键
 *
 * 身份键就是 `head` 本身（**不含**末尾的 `.`）。
 * 它承担了以下三件事：
 *  - 存在性 / 去重检查（"存在即报错"的判据）；
 *  - `retractClause(head)` 的精确定位；
 *  - 检索入口（"找到了关于 `ancestor(X, Y)` 的所有条目"）。
 *
 * ⚠️ `head` 的规范化（去首尾空白、去尾部句点）由 `normalizeClausePart()`
 *    统一处理；主进程/worker/调用方不得各自发明规范化规则。
 *
 * ⚠️ head 内**不得**包含 `:-`（主体部分应放到 `body`）。
 */
export interface PrologClause {
    /**
     * 规则/事实的头部文本，**不含**终止句点。
     * 例：
     *  - `parent(alice, bob)`
     *  - `ancestor(X, Y)`
     */
    readonly head: string;
    readonly kind: PrologClauseKind;
    /**
     * 规则的 body（仅 `kind === 'rule'` 时有意义）。
     * 例：`parent(X, Y)`。
     *
     * 事实应省略此字段；若误填会被 `toPrologSource()` 拒绝。
     */
    readonly body?: string;
    /** 自然语言定义/语义描述（"这条东西是什么"）。 */
    readonly description?: string;
    /**
     * 发现这条事实/规则的背景与理由，由 LLM 撰写。
     *
     * 用途：未来调整/撤回时能追溯"当时为什么这么写"。
     * 与 `description` 的区别：`description` 描述内容本身；
     * `rationale` 描述写入时的推理上下文。
     */
    readonly rationale?: string;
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
     * 查询超时（毫秒）。
     *
     * ⚠️ 当前 manager 侧实际使用的是 `SwiplManagerOptions.rpcTimeoutMs`，
     *    本字段尚未接线。保留它是因为查询级 timeout 是合理的诉求，
     *    后续可由 manager 透传（`Math.min(rpcTimeoutMs, timeoutMs)`）。
     */
    readonly timeoutMs?: number;
}

export type PrologValidationSeverity = 'error' | 'warning';

export interface PrologValidationIssue {
    readonly severity: PrologValidationSeverity;
    readonly message: string;
    /** 若问题可定位到某条目，回填其 head。 */
    readonly head?: string;
    /** 原始 source 片段（如语法错误那一段）。 */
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

/**
 * 同步状态（存储在 KV：`ProjectDbKeys.prologSyncState(instanceId)`）。
 *
 * 描述 SQLite → LanceDB → main.pl 三个存储的同步进度：
 *  - `sqliteRev`：最近一次 SQLite 写入的 revision 标签（`iso#random` 格式，
 *    见 `PrologStore` 的 markDirty）；
 *  - `lanceRev`：LanceDB 最近一次同步完成的 revision（== 同步时 input 的
 *    sqliteRev）；
 *  - `plRev`：main.pl 最近一次 flush 的 revision（由 instance.flush 写，
 *    等同当时 sqliteRev；用于精确判断 main.pl 是否 stale）；
 *  - `dirty`：是否存在"SQLite 写入尚未同步到 LanceDB"（显式布尔，热路径
 *    检查时比比较字符串快）；
 *  - `lastSyncedAt`：LanceDB 最近一次成功同步的时间（审计 / UI 展示用）。
 *
 * 不变量（任意时刻应成立）：
 *   - dirty === true  → sqliteRev !== lanceRev（或有 NULL lanceRev 且数据非空）
 *   - dirty === false → sqliteRev === lanceRev（若有数据）
 */
export interface PrologSyncState {
    readonly sqliteRev: string;
    readonly lanceRev: string | null;
    readonly plRev: string | null;
    readonly dirty: boolean;
    readonly lastSyncedAt: string | null;
}
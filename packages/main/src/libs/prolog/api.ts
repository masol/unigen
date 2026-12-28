import type { ISessionService } from '$types/blueprint/services.js';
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
     * 确保某 `basePath`（通常＝项目根目录）对应的一个 Prolog 实例已就绪。
     *
     * `instanceId` 语义：同一项目下**逻辑思维空间**的命名（默认 `'default'`）。
     * 一个项目可启用多份相互独立的"逻辑思维"，各自维护自己的 head 集合。
     *
     * 幂等：同一 (basePath, instanceId) 重复调用，返回同一实例代理。
     *
     * 生命周期：
     *  - 若当前存在 `IRunnerContext`，实例会被注册到其 `services` 容器；
     *  - 该容器关闭时会调用 `close()`，实例进入可配置的缓冲期（默认 5 分钟）；
     *  - 缓冲期内再次 `ensureSwipl()` 会复用实例并取消销毁倒计时；
     *  - 缓冲期结束后由实例自行释放 worker 实例并自管理器移除。
     */
    ensureSwipl(basePath: string, instanceId?: string): Promise<SwiplInstance>;

    /**
     * 立即释放指定实例（不关服务本身）。不存在则 no-op。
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
 *
 * 实例同时是一个会话级服务：`type` 由管理器按 `(basePath, instanceId)`
 * 生成，供 `ISessionServices` 进行生命周期管理。
 */
export interface SwiplInstance extends ISessionService {
    readonly basePath: string;
    readonly instanceId: string;

    /**
     * 重新加载项目级 pl 文件（如存在）。会覆盖当前内存的 clause 池。
     */
    loadProject(): Promise<void>;

    /**
     * 批量断言（1 或 N 条）。
     *
     * 语义要点：
     *  - **身份键是 `head`**（规范化后）。同 head 已存在时的行为由
     *    `options.onExisting` 决定（默认 `'reject'`，即"存在即报错"）。
     *  - **单批内逐条处理**：即使有 rejected，其他条目仍会被接受并落盘。
     *    调用方需要**同时**查看 `accepted` 和 `rejected` 两个数组。
     *  - 若有任何条目被接受，flush（写 pl 文件 + 通知 worker 全量重载）。
     *  - 若 `options.runValidation !== false` 且本批有 accepted，
     *    会自动跑一次 `validate()` 并把结果回传——这是"逻辑空间
     *    冲突检查"的接入口。
     */
    assertClauses(
        clauses: readonly PrologClause[],
        options?: AssertClausesOptions,
    ): Promise<AssertClausesResult>;

    /**
     * 按 head 撤回一条事实/规则。
     *
     * ⚠️ 仅对已在内存 clause 池中的 head 有精确效果；"来自老旧 pl 文件的
     * 初始 clause"没有可用的规范化 head（先经 `rebuildFrom` 完整框定）。
     * DB 接入后以 DB 为准。
     */
    retractClause(head: string): Promise<void>;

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

    /**
     * 验证知识库（语法 + 装载错误 + 语义冲突的扩展点）。
     *
     * 当前实现语义："全量重载并捕获语法/装载错误"。语义级冲突检测
     * （`false` 是否可推导、双向事实矛盾等）尚未实现——但这是**唯一的**
     * 冲突检查入口，后续升级只需替换内部实现。
     */
    validate(): Promise<PrologValidationReport>;

    /** 生成查询的证明树（当前是低成本占位实现）。 */
    explain(query: string, options?: PrologQueryOptions): Promise<PrologProofResult>;
}

/**
 * `assertClauses` 的选项。
 */
export interface AssertClausesOptions {
    /**
     * head 已存在时的行为。
     *
     * - `'reject'`（默认）：该条被拒绝，进入 `rejected`，**不**阻断同批其他条。
     * - `'skip'`：静默忽略，该条既不在 `accepted` 也不在 `rejected`。
     * - `'replace'`：覆盖已有条目，旧 heads 内容被新内容替换。
     */
    readonly onExisting?: 'reject' | 'skip' | 'replace';

    /**
     * 是否在本批 accepted 之后执行一次 `validate()` 作为冲突检查。
     * 默认 true；若只想"写入"而不想付一次全量重载代价，可传 false。
     */
    readonly runValidation?: boolean;
}

/** `assertClauses` 中被拒绝的一条。 */
export interface PrologRejectedClause {
    /** 规范化后的 head（与 accepted 的 head 对齐使用）。 */
    readonly head: string;
    readonly reason: 'exists';
    /** 原始输入条目（原样回传，便于调用方定位）。 */
    readonly clause: PrologClause;
}

/**
 * `assertClauses` 的结果。
 *
 * 三个维度缺一不可：
 *  - `accepted`：成功的；
 *  - `rejected`：因重复被拒的；
 *  - `validation`：本次操作后的知识库健康状况——上层据此"约束 LLM 重新改进"。
 */
export interface AssertClausesResult {
    readonly accepted: readonly PrologClause[];
    readonly rejected: readonly PrologRejectedClause[];
    readonly validation: PrologValidationReport;
}
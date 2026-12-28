import type { ISessionService } from '$types/blueprint/services.js';
import type {
    PrologClause,
    PrologProofResult,
    PrologQueryOptions,
    PrologQueryResult,
    PrologValidationReport,
} from './types.js';

export interface SwiplService {
    ensureSwipl(
        basePath: string,
        instanceId?: string,
    ): Promise<SwiplInstance>;
    releaseSwipl(basePath: string, instanceId?: string): Promise<void>;
    shutdown(): Promise<void>;
}

/**
 * 一个项目的 Swipl 实例代理。
 *
 * 所有方法均为 async（跨 worker 调用）。并发 `ensureSwipl` 拿到的是
 * 同一个 `SwiplInstance` 代理对象。
 */
export interface SwiplInstance extends ISessionService {
    readonly basePath: string;
    readonly instanceId: string;

    loadProject(): Promise<void>;

    assertClauses(
        clauses: readonly PrologClause[],
        options?: AssertClausesOptions,
    ): Promise<AssertClausesResult>;

    retractClause(head: string): Promise<void>;

    /**
     * 批量删除多个 head。
     *
     * 语义与逐条 `retractClause(head)` 等价,但:
     *  - 只触发一次 worker `rebuildInstance` + 一次 main.pl 写盘
     *    （`retractClause` 每次都要 flush 一次,是 O(N) 的全量 load）;
     *  - 不存在的 head 静默跳过（**不抛错**）;
     *  - 重复的 head 只删除一次（对输入 order 保持稳定）;
     *  - 空数组是 no-op（不触发 flush）。
     *
     * 关于"不抛错"的取舍:与单条 `retractClause(head)` "未找到即抛"的
     * 语义不同。批量删除里"部分不存在"是常态（调用方在上层往往已经做了
     * 存在性过滤，或用户误传已 purge 的项）;抛错会让整个批量失败,明显
     * 不友好。保持幂等 / 静默跳过是本接口的预期语义。
     *
     * @returns 实际删除的 head（已 normalize + 去重）。
     */
    retractMany(heads: readonly string[]): Promise<string[]>;

    rebuildFrom(clauses: readonly PrologClause[]): Promise<void>;

    query(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologQueryResult>;

    validate(): Promise<PrologValidationReport>;

    explain(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologProofResult>;

    /**
     * 读取 instance 级 meta。
     *
     * meta 是供未来扩展使用的自由字段，不参与 clause 的唯一性或语义；
     * 由 `store` 持久化。默认 `{}`。
     */
    getMeta(): Promise<Record<string, unknown>>;

    /**
     * 浅合并 patch 到 instance 级 meta，返回合并后的完整对象。
     *
     * 不触碰 clause 池；不会触发 flush（meta 不参与 worker rebuild）。
     */
    setMeta(
        patch: Record<string, unknown>,
    ): Promise<Record<string, unknown>>;
}

export interface AssertClausesOptions {
    readonly onExisting?: 'reject' | 'skip' | 'replace';
    readonly runValidation?: boolean;
}

export interface PrologRejectedClause {
    readonly head: string;
    readonly reason: 'exists';
    readonly clause: PrologClause;
}

export interface AssertClausesResult {
    readonly accepted: readonly PrologClause[];
    readonly rejected: readonly PrologRejectedClause[];
    readonly validation: PrologValidationReport;
}
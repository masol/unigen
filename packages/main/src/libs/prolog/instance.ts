// packages/main/src/libs/prolog/instance.ts
import type { ISessionServices } from '$types/blueprint/services.js';
import Logger from 'electron-log/main.js';
import { promises as fs } from 'node:fs';
import type {
    AssertClausesOptions,
    AssertClausesResult,
    PrologRejectedClause,
    SwiplInstance,
} from './api.js';
import { normalizeClausePart, toPrologSource } from './clauses.js';
import {
    getPrologMainFileFromBasePath,
    makePrologInstanceKey,
} from './paths.js';
import {
    recordToClause,
    type PrologStore,
} from './store.js';
import type {
    PrologClause,
    PrologProofResult,
    PrologQueryOptions,
    PrologQueryResult,
    PrologValidationIssue,
    PrologValidationReport,
} from './types.js';
import type { SwiplWorkerTransport } from './worker-client.js';
import type { SwiplWorkerQueryOptions } from './worker/protocol.js';

/**
 * 管理器内部使用的实例协作面。
 *
 * 对业务方仍然只暴露 `SwiplInstance`；生命周期相关方法只给管理器使用。
 */
export interface ManagedSwiplInstance extends SwiplInstance {
    ensureReady(): Promise<void>;
    isReusable(): boolean;
    tryRevive(): boolean;
    registerToSession(services: ISessionServices | null): void;
    destroyNow(): Promise<void>;
}

export interface SwiplInstanceImplConfig {
    readonly basePath: string;
    readonly instanceId: string;
    readonly key: string;
    readonly workerKey: string;
    readonly workerClient: SwiplWorkerTransport;
    readonly store: PrologStore;
    readonly closeGraceMs: number;
    readonly onDestroyed: (instance: ManagedSwiplInstance) => void;
}

export function createSwiplInstance(
    config: SwiplInstanceImplConfig,
): ManagedSwiplInstance {
    return new SwiplInstanceImpl(config);
}

/**
 * 单个 Prolog 会话的客户端实现。
 *
 * 职责边界：
 *  - 维护实例级 clause 池（内存镜像），并对外暴露 meta；
 *  - 参与会话生命周期（ISessionService）；
 *  - 通过 SwiplWorkerTransport 访问 worker，不直接管理线程。
 *
 * 持久化模型（v3，SQLite 为唯一真相源）：
 *  - `store` 是 truth（写 SQLite），`clauses` 是内存镜像；
 *  - `main.pl` 只是**可读快照**：每次 flush 都会写出，不读入；
 *  - 首次加载：SQLite 为空（新 project）时即空知识库；SQLite 有数据即加载；
 *  - 无旧版本兼容路径（本系统为新开发，无历史数据）。
 *
 * 写入原子性（v4）：
 *  - `assertClauses` 是**原子提交**：先在候选状态上跑全量验证；
 *    · validation.ok=true → 落 DB / worker / main.pl；
 *    · validation.ok=false → 不落盘、回滚内存镜像（worker），accepted 返回空；
 *  - 由此保证"数据库里的 clause 池始终处于通过验证的状态"。
 */
class SwiplInstanceImpl implements ManagedSwiplInstance {
    readonly basePath: string;
    readonly instanceId: string;
    readonly type: string;

    private readonly workerKey: string;
    private readonly workerClient: SwiplWorkerTransport;
    private readonly store: PrologStore;
    private readonly closeGraceMs: number;
    private readonly onDestroyed: (instance: ManagedSwiplInstance) => void;
    private readonly mainFile: string;

    /**
     * 内存 clause 池，键 = 规范化后的 head。
     *
     * 每次变更会同步写入 `this.store`；`this.store` 才是 truth。
     */
    private readonly clauses = new Map<string, PrologClause>();

    private readyPromise: Promise<void> | null = null;
    private closeTimer: ReturnType<typeof setTimeout> | null = null;
    private destroyPromise: Promise<void> | null = null;
    private destroyed = false;

    /**
     * 当前实例被注册到多少个不同的会话服务容器中。
     * 每个容器关闭时调用一次 `close()`；只有计数归零后才进入销毁缓冲。
     */
    private sessionRegistrations = 0;

    constructor(config: SwiplInstanceImplConfig) {
        this.basePath = config.basePath;
        this.instanceId = config.instanceId;

        // type 直接从「自己的」basePath + instanceId 派生，不依赖 manager
        // 传进来、格式由另一方决定的不透明 `config.key`：
        //  - 语义上 type 就是"这个 instance 是谁"的标识，理应自证；
        //  - 避免 key 格式演化时 type 忘了跟进而造成"同逻辑 instance 换了 type"。
        this.type = makeSwiplServiceType(config.basePath, config.instanceId);

        this.workerKey = config.workerKey;
        this.workerClient = config.workerClient;
        this.store = config.store;
        this.closeGraceMs = config.closeGraceMs;
        this.onDestroyed = config.onDestroyed;

        // 每个 instance 写自己的快照文件：多 instance 共用一个 main.pl 会
        // 互相覆盖（见 paths.ts 的 getPrologMainFileName 注释）。
        this.mainFile = getPrologMainFileFromBasePath(
            config.basePath,
            config.instanceId,
        );
    }

    // --------------------------------------------------------------------------
    // ManagedSwiplInstance
    // --------------------------------------------------------------------------

    ensureReady(): Promise<void> {
        if (!this.isReusable()) {
            return Promise.reject(
                new Error('[SwiplInstance] 实例正在销毁或已销毁'),
            );
        }
        if (this.readyPromise) return this.readyPromise;

        this.readyPromise = this.doInitialLoad().catch(err => {
            this.readyPromise = null;
            throw err;
        });
        return this.readyPromise;
    }

    isReusable(): boolean {
        return !this.destroyed && this.destroyPromise === null;
    }

    tryRevive(): boolean {
        if (!this.isReusable()) return false;
        this.clearCloseTimer();
        return true;
    }

    registerToSession(services: ISessionServices | null): void {
        if (!services) return;

        // 容器里已是自己：此前注册过，短路返回。
        // （必须短路，否则同一容器重复 register 会让计数 > 实际注册数，
        //  close() 的扣减永远到不了 0，实例变成永不销毁。）
        if (services.get(this.type) === this) return;

        // 容器里可能是 null（首次注册），也可能残留一个已销毁的旧实例
        // （异常路径 / 容器尚未清理槽位）。两种情况都必须主动重新注册，
        // 否则本实例收不到容器的 close() 通知，永远不会进入销毁缓冲。
        // 注册是否覆盖旧槽位由容器语义决定；返回 false 表示未计入本次
        // 注册，不递增计数。
        if (services.register(this)) {
            this.sessionRegistrations += 1;
        }
    }

    destroyNow(): Promise<void> {
        if (this.destroyPromise) return this.destroyPromise;

        this.clearCloseTimer();

        this.destroyPromise = (async () => {
            try {
                await this.workerClient.releaseInstance(this.workerKey);
            } catch {
                // worker 可能已关闭或实例不存在；释放属于 best-effort。
            } finally {
                this.clauses.clear();
                this.readyPromise = null;
                this.sessionRegistrations = 0;
                this.destroyed = true;
                this.onDestroyed(this);
            }
        })();

        return this.destroyPromise;
    }

    // --------------------------------------------------------------------------
    // ISessionService
    // --------------------------------------------------------------------------

    async close(): Promise<void> {
        if (this.sessionRegistrations > 0) {
            this.sessionRegistrations -= 1;
        }
        if (this.sessionRegistrations === 0) {
            this.scheduleDestroy();
        }
    }

    // --------------------------------------------------------------------------
    // SwiplInstance
    // --------------------------------------------------------------------------

    async loadProject(): Promise<void> {
        this.assertReusable();

        this.readyPromise = null;
        this.clauses.clear();

        // 释放旧 worker 实例，随后 ensureReady() 会从 DB 重新加载。
        await this.workerClient.releaseInstance(this.workerKey);
        await this.ensureReady();
    }

    async assertClauses(
        clauses: readonly PrologClause[],
        options?: AssertClausesOptions,
    ): Promise<AssertClausesResult> {
        await this.ensureReady();

        const onExisting = options?.onExisting ?? 'reject';
        const runValidation = options?.runValidation ?? true;

        // 1. 先在**候选快照**上模拟写入，不改动内存镜像。
        //
        //    候选快照 = 现有 clauses 的副本 + 本次待写入项。
        //    · reject / skip 分支：直接反映「会跳过的项」到 rejected；
        //    · replace 分支：覆盖候选中的旧值；
        //    · 保证 accepted / rejected 与后续 verify 结果严格对应。
        //
        //    accepted 语义（本轮审查修复）：
        //     · 以 normalized head 为身份键，同一 head 只出现一次；
        //     · 同 batch 内出现重复 head（replace 场景）时，只有最后提交
        //       的那一条进入 accepted 与 candidates —— last-write-wins。
        //       原实现是 `accepted.push(clause)` 无条件 push，导致
        //       `accepted.length > candidates 大小`：调用方 LLM 以为 N 条
        //       都落盘，实际只有 1 条；而 accepted[0] 可能是已被覆盖的旧值，
        //       后续 retract 时引用它会被 DB 命中但语义不符预期。
        //     · accepted 里的 head 全部为 normalized 形态（与 DB 键一致）
        //       —— 否则调用方拿 accepted[i].head 去 prolog_retract 时，
        //       若 LLM 原本传了带尾点的 head 而 accepted 保留原文，
        //       会造成后续交互中"引用的 head 与提交时不同"的认知错位。
        const candidates = new Map<string, PrologClause>(this.clauses);
        const accepted: PrologClause[] = [];
        const acceptedIndex = new Map<string, number>();
        const rejected: PrologRejectedClause[] = [];

        for (const clause of clauses) {
            const head = normalizeClausePart(clause.head);

            // 尽早构造 normalized clause 副本 —— accepted 与 candidates
            // 都以 normalized 形态落地。若 normalize 未造成变化（head
            // 本就规范），直接复用原 clause 对象（零开销）。
            const normalizedClause: PrologClause =
                head === clause.head ? clause : { ...clause, head };

            if (candidates.has(head)) {
                if (onExisting === 'reject') {
                    rejected.push({ head, reason: 'exists', clause });
                    continue;
                }
                if (onExisting === 'skip') {
                    continue;
                }
                // replace：**不 delete** 直接 set —— 覆盖 Map 里的 value
                // 但保留原插入位置。（同 functor/arity 的多条 clause 顺序
                // 影响 Prolog 求解顺序，是真实语义；原实现 delete+set 会把
                // 覆盖项挪到末尾造成隐藏的顺序抖动。）
            }

            candidates.set(head, normalizedClause);

            // accepted：同一 head 在 batch 内重复提交（replace 分支允许）
            // 时，用 acceptedIndex 定位旧位置并覆盖 —— 保持"首现位置"的
            // 稳定顺序 + last-write-wins 的内容。
            const prevIdx = acceptedIndex.get(head);
            if (prevIdx !== undefined) {
                accepted[prevIdx] = normalizedClause;
            } else {
                acceptedIndex.set(head, accepted.length);
                accepted.push(normalizedClause);
            }
        }

        // 2. 无接受项：不影响知识库，唯一副作用是返回历史 validation 报告
        //    （runValidation=true 时仍跑一次，便于调用方一致读 ok / issues）。
        if (accepted.length === 0) {
            const validation = runValidation
                ? await this.#validateCandidate(candidates)
                : { ok: true, issues: [] as readonly PrologValidationIssue[] };
            return { accepted: [], rejected, validation };
        }

        // 3. 全量验证（runValidation=true）：在**候选状态**上做一致性校验。
        //    校验失败 → 整体回滚，不落盘、不改内存；accepted 返回空。
        if (runValidation) {
            const validation = await this.#validateCandidate(candidates);
            if (!validation.ok) {
                // ⚠️ 关键回滚：validateCandidate 内部调用 `validate(key, sources)`
                // 已在 worker 上把候选源装入 user 模块。若不回滚，
                // 后续 query/explain 会读到一个"未通过验证"的候选态 ——
                // 破坏原子性，LLM 以为没写入但推导结果会看到脏数据。
                await this.#rollbackWorkerToCurrent();
                return { accepted: [], rejected, validation };
            }
            this.clauses.clear();
            for (const [key, c] of candidates) this.clauses.set(key, c);

            await this.store.replaceAll(Array.from(this.clauses.values()));

            // workerSynced=true：`#validateCandidate` 已经通过
            // `workerClient.validate(key, sources)` 把候选源装进 worker 的
            // user 模块，而候选源 == 此刻的 this.clauses。再 rebuild 一次
            // 等于把同一批 source 完整 load 两遍（validate 一次、flush 一次）。
            //
            // 安全性：能走到这里的路径必然 `sources.length > 0`
            // （accepted.length > 0 ⇒ candidates 非空 ⇒ 结构校验通过 ⇒
            //  buildSources 非空），因此 validate 一定真的执行过 applySources。
            await this.flush({ workerSynced: true });

            return { accepted, rejected, validation };
        }

        // 4. runValidation=false：调用方明确要求跳过验证，直接落盘。
        this.clauses.clear();
        for (const [key, c] of candidates) this.clauses.set(key, c);

        await this.store.replaceAll(Array.from(this.clauses.values()));
        await this.flush();

        return { accepted, rejected, validation: { ok: true, issues: [] } };
    }

    async retractClause(head: string): Promise<void> {
        await this.ensureReady();

        const key = normalizeClausePart(head);
        if (!this.clauses.has(key)) {
            throw new Error(
                `[SwiplInstance] retractClause: 未在 clause 池找到 head="${head}"。`,
            );
        }

        this.clauses.delete(key);
        await this.store.delete(key);
        await this.flush();
    }

    /**
     * 批量删除 head。
     *
     * 与逐条 `retractClause(head)` 相比，只触发一次 flush:
     * `retractClause` 每次都要走 `store.delete` + `flush`（内部含一次
     * worker `rebuildInstance`（全量 load）+ 一次 main.pl 原子写盘 + KV
     * `markPlSynced`）。批量删除 N 条时是 N× 全量 load;这里只做 1×。
     *
     * 不抛错的理由（详见 api.ts 里 `retractMany` 的接口注释）：批量场景下
     * "部分不存在"是常态(input 已经过上层缺失检查 / 用户误传已 purge 项),
     * 抛错会撕裂批量语义。
     *
     * 幂等性 / 顺序:
     *  - 输入 normalize 后按首现顺序保留、去重;
     *  - 跳过 `this.clauses` 中不存在的 head（**不改** `existing` 由上层
     *    按此处的返回值来区分 removed 与 missing 的做法——上层 `prolog_retract`
     *    在进入前已按 DB 做过 missing 检查,此处再 catch instance 池的
     *    理论不一致）。
     */
    async retractMany(heads: readonly string[]): Promise<string[]> {
        await this.ensureReady();

        const keys: string[] = [];
        const seen = new Set<string>();
        for (const raw of heads) {
            const key = normalizeClausePart(raw);
            if (!key || seen.has(key)) continue;
            if (!this.clauses.has(key)) continue;
            seen.add(key);
            keys.push(key);
        }

        if (keys.length === 0) return [];

        for (const key of keys) {
            this.clauses.delete(key);
            await this.store.delete(key);
        }
        await this.flush();

        return keys;
    }

    async rebuildFrom(clauses: readonly PrologClause[]): Promise<void> {
        await this.ensureReady();

        const map = new Map<string, PrologClause>();
        for (const c of clauses) {
            const head = normalizeClausePart(c.head);
            if (map.has(head)) {
                throw new Error(
                    `[SwiplInstance] rebuildFrom: 存在重复 head: ${head}`,
                );
            }
            map.set(head, c);
        }

        this.clauses.clear();
        for (const [key, clause] of map) {
            this.clauses.set(key, clause);
        }

        await this.store.replaceAll(
            Array.from(this.clauses.values()),
        );
        await this.flush();
    }

    async query(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologQueryResult> {
        await this.ensureReady();
        return this.workerClient.query(
            this.workerKey,
            query,
            toWorkerQueryOptions(options),
        );
    }

    async validate(): Promise<PrologValidationReport> {
        await this.ensureReady();
        return this.workerClient.validate(this.workerKey);
    }

    async explain(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologProofResult> {
        await this.ensureReady();
        return this.workerClient.explain(
            this.workerKey,
            query,
            toWorkerQueryOptions(options),
        );
    }

    // --------------------------------------------------------------------------
    // meta 扩展位（供未来扩展；不侵入 clause 语义）
    // --------------------------------------------------------------------------

    async getMeta(): Promise<Record<string, unknown>> {
        return this.store.getMeta();
    }

    async setMeta(
        patch: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        return this.store.setMeta(patch);
    }

    // --------------------------------------------------------------------------

    private assertReusable(): void {
        if (!this.isReusable()) {
            throw new Error('[SwiplInstance] 实例正在销毁或已销毁');
        }
    }

    /**
     * 首次加载：从 SQLite 读 truth。
     *
     * 规则（无旧版本兼容分支）：
     *   - SQLite 有 clause → 载入内存镜像；
     *   - SQLite 空 → 空知识库（新 project 的正常初始态）；
     *   - 载入完成后将当前 clause 状态同步到 worker（若为空则传 null）。
     */
    private async doInitialLoad(): Promise<void> {
        const doc = await this.store.load();

        this.clauses.clear();
        for (const record of doc.clauses) {
            this.clauses.set(record.head, recordToClause(record));
        }

        const sources = this.buildSources();
        await this.workerClient.ensureInstance(
            this.workerKey,
            sources.length > 0 ? sources.join('\n') : null,
        );
    }

    /**
     * 把给定 clause 池合成为 "worker 可执行 source 列表"。
     *
     * 每个 clause 经 `toPrologSource()` 转成 prolog 源文本；顺序稳定
     * （Map 插入序）便于日志对照。缺省输入为当前内存镜像 `this.clauses`。
     */
    private buildSources(
        map: ReadonlyMap<string, PrologClause> = this.clauses,
    ): string[] {
        const sources: string[] = [];
        for (const clause of map.values()) {
            sources.push(toPrologSource(clause));
        }
        return sources;
    }

    /**
     * 在候选 clause 池上做全量验证。
     *
     * ⚠️ **副作用**：调用 `workerClient.validate(key, sources)` 会先把候选
     * 源装入 worker 的 user 模块（等价于替换 `inst.sources`），再执行校验。
     * 无论 validation.ok 与否，worker 都会停在候选态。调用方
     * （`assertClauses`）必须在 validation 失败时显式
     * `#rollbackWorkerToCurrent()` 恢复——否则后续 query/explain 会读到
     * 未提交的候选数据。
     *
     * 空候选集：直接健康报告（不 rebuild worker）。
     *
     * 前置：先做**结构级校验**（`toPrologSource`）并把失败转为 issues。
     * 这类错误是纯数据契约问题（空 head / head 含 `:-` / rule 缺 body /
     * fact 带 body），与 SWI 无关、确定性判定，不该把候选源灌给 worker
     * 再等它失败：
     *  - 走 worker 会让反馈依赖 SWI 报错文案，LLM 难以对齐到具体 clause；
     *  - 走 worker 会污染 worker 的 user 模块（候选态），不必要地开销一次 load；
     *  - `toPrologSource` 是唯一的结构契约（flush 时也以它为准），提前
     *    复用可保证"validation 通过 ⇒ flush 一定不会因结构问题抛错"。
     */
    async #validateCandidate(
        candidate: ReadonlyMap<string, PrologClause>,
    ): Promise<PrologValidationReport> {
        // 1. 结构级校验：纯数据契约，与 SWI 无关。
        const structuralIssues: PrologValidationIssue[] = [];
        for (const clause of candidate.values()) {
            try {
                toPrologSource(clause);
            } catch (err) {
                const head =
                    normalizeClausePart(clause.head) || clause.head;
                structuralIssues.push({
                    severity: 'error',
                    message:
                        err instanceof Error ? err.message : String(err),
                    ...(head ? { head } : {}),
                });
            }
        }

        if (structuralIssues.length > 0) {
            return { ok: false, issues: structuralIssues };
        }

        const sources = this.buildSources(candidate);

        // 空候选集：直接报告健康（保持与 validate() 空知识库同语义）。
        if (sources.length === 0) {
            return { ok: true, issues: [] };
        }

        // 直接传 sources 给 validate，避免「先 rebuild 再 validate」的双重加载：
        //  - 单次调用内完成「清空 + 装入候选 + 捕获加载失败 + 收集 warning」；
        //  - 语法/加载错误不再走 exception 通道，而是被 host.validate 内部
        //    catch 收敛进 issues —— "冲突与错误在 validation.issues 返回"
        //    的契约前提；否则 assertClauses 的 validation.ok=false 分支
        //    （含 rollback + accepted:[] 原子回滚）会被绕过。
        //
        // 副作用（已有契约）：validate 会把 worker 的 user 模块更新为候选源。
        // 无论 validation.ok 与否，worker 都会停在候选态；后续 rollback 或
        // 提交路径由调用方统一处理。
        return this.workerClient.validate(this.workerKey, sources);
    }

    /**
     * 回滚 worker 到当前 `this.clauses` 状态（由 validation 失败触发）。
     *
     * 语义：把 worker 内 user 模块从"候选态"清回"当前已提交态"；
     * 只作用 worker，不动 SQLite / main.pl / 内存镜像。
     *
     * best-effort：即使 worker 出错也只记 warn，主语义是"拒绝写入"，
     * 不因回滚失败把 exceptions 抛给调用方把拒绝语义淹没。
     */
    async #rollbackWorkerToCurrent(): Promise<void> {
        try {
            await this.workerClient.rebuildInstance(
                this.workerKey,
                this.buildSources(),
            );
        } catch (err) {
            Logger.warn(
                `[SwiplInstance] validation 失败后回滚 worker 失败` +
                `（instance=${this.instanceId}）：`,
                err,
            );
        }
    }

    /**
     * 把当前内存 state flush 到 worker（+ main.pl 快照）。
     *
     * DB 由调用方在 flush 前已同步（assertClauses / retractClause /
     * rebuildFrom 内均已写 DB），因此这里不需要再写 DB。
     *
     * @param opts.workerSynced
     *   调用方是否已经**保证** worker 内的 user 模块 == 当前 `this.clauses`。
     *   `assertClauses` 走完 `validation.ok=true` 后即成立（validate 会把
     *   候选源 `applySources` 进 worker，候选源就是此刻的 this.clauses）。
     *   为 true 时跳过 worker rebuild —— 否则每次 assert 都要把同一批
     *   source 完整 `load_files` 两遍（validate 一次 + flush 一次）。
     *   其余调用方（retract / rebuildFrom）必须传 false（默认）。
     */
    private async flush(
        opts: { workerSynced?: boolean } = {},
    ): Promise<void> {
        const sources = this.buildSources();

        // 1. 通知 worker 全量重建（先 worker，后快照，快照失败不阻断）。
        //
        // 空池也走 `rebuildInstance(key, [])`：
        // host 侧 `applySources` 会先 `clearUserModule` 清空 user 模块，
        // 因为 joined 为空而不再 load —— 语义与旧实现的
        // "releaseInstance + ensureInstance(null)" 等价（都是空知识库），
        // 但不会重新实例化一个 6MB 级的 SWIPL wasm 模块。
        // 旧实现在"删掉最后一条 clause"时每次都会新建 SWIPL，代价极高。
        if (!opts.workerSynced) {
            await this.workerClient.rebuildInstance(this.workerKey, sources);
        }

        // 2. main.pl 作为只读快照导出（供人工排查 / 后续 Lance 同步参考）。
        const content = sources.length > 0 ? sources.join('\n') + '\n' : '';
        await writeFileAtomic(this.mainFile, content);

        // 3. 标记 main.pl 已同步的 rev（供外部观察 plRev）。
        //    best-effort：kv 写入失败不应阻断 flush 主流程（worker 与
        //    main.pl 都已生效，只是 plRev 显示陈旧）。
        try {
            this.store.markPlSynced();
        } catch (err) {
            Logger.warn(
                `[SwiplInstance] markPlSynced 失败（instance=${this.instanceId}）：`,
                err,
            );
        }
    }

    private scheduleDestroy(): void {
        if (!this.isReusable()) return;
        if (this.closeTimer) return;

        this.closeTimer = setTimeout(() => {
            this.closeTimer = null;
            void this.destroyNow();
        }, this.closeGraceMs);

        // 不让销毁定时器阻止 Node 进程正常退出。
        const timer = this.closeTimer as unknown as { unref?: () => void };
        timer.unref?.();
    }

    private clearCloseTimer(): void {
        if (this.closeTimer) {
            clearTimeout(this.closeTimer);
            this.closeTimer = null;
        }
    }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

/**
 * 构造 session services 容器里用于寻址本 instance 的 type 字符串。
 *
 * 契约要点（受 SwiplService / session services 容器依赖）：
 *  - 必须包含足够信息唯一标识 (basePath, instanceId) 这一逻辑 instance；
 *  - 不同 instance（不同 basePath 或 instanceId）不得返回相同的 type；
 *  - 相同 (basePath, instanceId) 的再次构造必须得到完全一致的 type：
 *    instance 被销毁后二次加载、或同一逻辑 instance 注册到多个会话时，
 *    容器都按 type 命中同一槽位。
 *
 * 具体编码走 `makePrologInstanceKey`（无歧义复合 key，见 paths.ts 注释），
 * `swipl:` 前缀用于和其它服务类型的命名空间隔离。
 *
 * 之所以 export：调用方若已有 (basePath, instanceId) 想先验预判 type
 *  （例如在 container 里反查某 instance 是否已注册），应通过本函数而不是
 * 自己拼字符串——自己拼必然要复刻无歧义编码细节，容易漂移。
 */
export function makeSwiplServiceType(
    basePath: string,
    instanceId: string,
): string {
    return `swipl:${makePrologInstanceKey(basePath, instanceId)}`;
}

function toWorkerQueryOptions(
    options?: PrologQueryOptions,
): SwiplWorkerQueryOptions {
    return {
        maxSolutions: options?.maxSolutions,
        once: options?.once,
    };
}

async function writeFileAtomic(
    filePath: string,
    content: string,
): Promise<void> {
    await fs.mkdir(nodePathDirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}`;
    await fs.writeFile(tmpPath, content, 'utf8');
    try {
        await fs.rename(tmpPath, filePath);
    } catch (err) {
        await fs.unlink(tmpPath).catch(() => {
            /* swallow */
        });
        throw err;
    }
}

/** 避免 instance.ts 为单个 dirname 调用引入整个 node:path（与 paths.ts 解耦）。 */
function nodePathDirname(filePath: string): string {
    const sepIndex = Math.max(
        filePath.lastIndexOf('/'),
        filePath.lastIndexOf('\\'),
    );
    return sepIndex >= 0 ? filePath.slice(0, sepIndex) : '.';
}
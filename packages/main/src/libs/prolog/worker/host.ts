// packages/main/src/libs/prolog/worker/host.ts
import type { PrologQueryResult, PrologSolution } from '../types.js';
import { SwiplEngine } from './engine.js';
import { enrichStaticProcedureError } from './errors.js';
import {
    buildAssertGoal,
    buildQueryGoal,
    buildRetractGoal,
    escapePrologString,
    sanitizeClauseList,
    stripTrailingDot,
} from './goals.js';
import type {
    SwiplLoadSpec,
    SwiplWorkerProtocol,
    SwiplWorkerQueryOptions,
} from './protocol.js';
import { asText, parseBindingLine, RECORD_SEP } from './wire.js';

const DEFAULT_MAX_SOLUTIONS = 16;
const HARD_MAX_SOLUTIONS = 256;

/**
 * 把 timeoutMs 估算为 call_with_inference_limit/3 的推理步数上限。
 *
 * swipl-wasm 构建不含 library(time)，call_with_time_limit/2 不可用；
 * 推理步数上限是当前可用的保底中断手段。它不是精确的墙钟超时：
 *  - 至少 MIN_INFERENCE_LIMIT 步，避免极小 timeoutMs 误杀正常查询；
 *  - 至多 MAX_INFERENCE_LIMIT 步，避免极大 timeoutMs 变成无上限；
 *  - 非法值（非有限数 / <=0）一律视为「不设超时」，与缺省一致。
 */
const INFERENCES_PER_MS = 1000;
const MIN_INFERENCE_LIMIT = 10_000;
const MAX_INFERENCE_LIMIT = 50_000_000;

/**
 * worker 内的实例宿主（线协议实现）。
 *
 * 职责：实例 Map 管理 + 协议方法编排（query / assert / retract 的业务语义）。
 * 单个 swipl wasm 引擎（初始化、虚拟会话写入、只读快照物化、goal 执行原语、
 * 装载与 user 模块归属记账）在 engine.ts；goal 文本构造在 goals.ts；
 * 记录编码与绑定解析在 wire.ts；错误翻译在 errors.ts。
 *
 * user 模块归属模型（核心不变式，实现见 engine.ts）：
 *   user 模块 = 引擎基线 glue ∪ 引擎懒装辅助 ∪ 我们的谓词(owned)。
 *   清理只允许触碰 owned，且逐项跳过 thread_local、单项 catch。
 *
 * goal 执行协议（所有自校验 goal 必须遵守）：
 *  - 成功分支显式绑定 QStatus = ok, QErr = ''；
 *  - 异常分支由 catch/3 恢复：QStatus = error + format('~p', [QCaught]) 写 QErr；
 *  - swipl-wasm 的 once() 在 goal 失败/读取异常时返回 truthy 空对象（非
 *    false/null），成败必须看 QStatus；也不得依赖「catch 整体失败」做控制流。
 */
export class SwiplHost implements SwiplWorkerProtocol {
    private readonly instances = new Map<string, SwiplEngine>();

    async ensureInstance(key: string, spec: SwiplLoadSpec): Promise<void> {
        if (this.instances.has(key)) return;

        const engine = await SwiplEngine.create();

        // 装载失败时不注册实例：否则后续所有调用都会命中半初始化实例。
        await this.applySources(engine, spec);

        this.instances.set(key, engine);
    }

    async rebuildInstance(key: string, spec: SwiplLoadSpec): Promise<void> {
        const engine = this.getInstance(key);
        await this.applySources(engine, spec);
    }

    async query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult> {
        const engine = this.getInstance(key);
        const once = options?.once === true;
        const max = once ? 1 : clampMax(options?.maxSolutions);
        const inferenceLimit = normalizeInferenceLimit(options?.timeoutMs);

        const goalSource = String(queryText ?? '').trim().replace(/\.\s*$/, '');
        if (goalSource.length === 0) {
            throw new Error('[SwiplWorker] query 不能为空');
        }

        // 一次性在 Prolog 里完成「解析 goal → 限制解数 → 判截断 → 格式化」。
        // 错误经 catch/3 转成 QErr 文本，由本方法抛出，避免"无解"与"通道异常"
        // 都表现为空结果。
        const res = await engine.runGoal(
            buildQueryGoal(
                escapePrologString(goalSource),
                max,
                once,
                inferenceLimit,
            ),
        );
        if (!res) {
            throw new Error(
                '[SwiplWorker] query 未返回状态变量（连 QStatus 都没有）：' +
                'SWI-Prolog 查询通道异常，无法判断是"无解"还是"失败"。',
            );
        }

        const status = asText(res.QStatus);
        if (status.length === 0) {
            // once() 对失败/异常 goal 返回 truthy 空对象：QStatus 缺失意味着
            // goal 没有走到任何绑定分支（读取失败、被环境中断等）。
            throw new Error(
                '[SwiplWorker] query failed: goal 未返回 QStatus（读取或执行中断，' +
                'SWI-Prolog 未给出错误详情）。',
            );
        }
        if (status !== 'ok') {
            throw new Error(
                `[SwiplWorker] query failed: ${asText(res.QErr) || '(SWI-Prolog 未给出错误详情)'
                }`,
            );
        }

        const out = asText(res.QOut);
        const solutions: PrologSolution[] = out
            .split(RECORD_SEP)
            .slice(1)
            .map((line) => ({ bindings: parseBindingLine(line) }));

        return {
            solutions,
            truncated: asText(res.QTrunc) === 'true',
        };
    }

    async assertClauses(
        key: string,
        clauses: readonly string[],
    ): Promise<number> {
        const engine = this.getInstance(key);
        const list = sanitizeClauseList(clauses);
        if (list.length === 0) return 0;

        let asserted = 0;
        // 归属记账的前置快照。null 表示快照获取失败（通道异常）——
        // 此时无法判断哪些谓词是「本次新增」的，记账时会保守地把 after 中
        // 所有非基线谓词都记为 owned（可能连带文件层谓词，但 abolish 对静态
        // 谓词会失败并被忽略，仅带来少量清理开销），保证动态子句在 rebuild
        // 时能被清掉。若沿用空 Set，absorbNewPredicates 会把所有谓词都视为
        // "已存在"而不记账，动态子句将永不进 owned 集合、rebuild 时清不掉。
        let before: Set<string> | null = null;
        try {
            before = new Set(await engine.listUserPredicates());
        } catch {
            // 归属记账失败不影响 assert 本身；后果只是动态层谓词晚一轮被回收。
        }

        // 逐条 assert：某条失败时报错并带上下文，之前已成功的子句保留
        // （增量测试语义下，"半成功 + 明确错误"比"全回滚"更好排查）。
        // 顶层指令在 goal 内显式 throw（见 goals.ts 的 buildAssertGoal），不再假成功。
        //
        // ⚠️ 失败路径必须补一次归属记账：此前成功的前缀子句已经进入 user 模块，
        // 若不记账，它们不在 ownedPredicates 里 → rebuild 时 abolish 清不掉 →
        // 与重装后的子句叠加，表现为「动态层粘住、forceReload 也清不掉」。
        for (const clause of list) {
            try {
                await engine.runChecked(
                    buildAssertGoal(stripTrailingDot(clause)),
                    `assert 失败（子句: ${clause}）`,
                );
            } catch (err) {
                await this.recordNewPredicates(engine, before);
                throw enrichStaticProcedureError(err, 'assert');
            }
            asserted += 1;
        }

        await this.recordNewPredicates(engine, before);
        return asserted;
    }

    async retractClauses(
        key: string,
        targets: readonly string[],
    ): Promise<number> {
        const engine = this.getInstance(key);
        let retracted = 0;
        // retract 只减不增，无需归属记账。
        for (const target of sanitizeClauseList(targets)) {
            try {
                const res = await engine.runChecked(
                    buildRetractGoal(stripTrailingDot(target)),
                    `retract 失败（目标: ${target}）`,
                );
                retracted += Number(res.QCount) || 0;
            } catch (err) {
                throw enrichStaticProcedureError(err, 'retract');
            }
        }
        return retracted;
    }

    async releaseInstance(key: string): Promise<void> {
        this.instances.delete(key);
    }

    async shutdown(): Promise<void> {
        this.instances.clear();
    }

    // --------------------------------------------------------------------------

    private getInstance(key: string): SwiplEngine {
        const engine = this.instances.get(key);
        if (!engine) {
            throw new Error(`[SwiplWorker] 未知实例 key=${key}（必须先调用 ensureInstance）`);
        }
        return engine;
    }

    /**
     * 补做一次归属记账（best-effort）。
     *
     * before 为 null（前置快照失败）时，把 after 中所有非基线谓词记为 owned；
     * 这样即使无法精确识别新增谓词，也不会让动态子句永久逃逸 rebuild 清理。
     * 可能连带文件层谓词，但 abolish 对静态谓词会失败并被忽略，仅增加少量
     * 清理开销，不改变功能语义。
     */
    private async recordNewPredicates(
        engine: SwiplEngine,
        before: ReadonlySet<string> | null,
    ): Promise<void> {
        try {
            const after = await engine.listUserPredicates();
            engine.absorbNewPredicates(before ?? new Set<string>(), after);
        } catch {
            // best-effort：记账失败不影响主流程；后果只是动态层谓词晚一轮回收。
        }
    }

    /**
     * 用给定 spec 整体替换知识层。
     *
     * 装载是累加语义，必须先清掉我们自己的谓词再装载，保证 rebuild
     * 后旧 clause 与动态子句层都不残留（否则 query 会看到脏数据）。
     *
     * includeFiles 由 master 扫描主文件静态引用推导（依赖在前、已中和装载
     * 指令），随 spec 下发；engine.loadKnowledge 统一写入虚拟会话目录并按序
     * 装载，再装主文件（FS 完全不可用时退回流式联合装载，失败即报不静默）。
     */
    private async applySources(
        engine: SwiplEngine,
        spec: SwiplLoadSpec,
    ): Promise<void> {
        await engine.abolishOwnedPredicates();

        // abolish 之后、装载之前的 user 清单：此刻仍在的才是「没清掉、需下
        // 一轮重试」的 owned（abolishOwnedPredicates 逐项 catch，失败静默）。
        // 用它修剪记账集合，避免 ownedPredicates 只增不减 —— 否则每次
        // rebuild 都会为早已消失的谓词再拼一段 abolish goal，开销与 goal
        // 文本随历史 assert / 装载记录单调增长。
        const before = new Set(await engine.listUserPredicates());
        engine.pruneOwned(before);

        try {
            await engine.loadKnowledge({
                realPath: spec.filePath,
                inlineSource: spec.source,
                includeFiles: spec.includeFiles,
            });
        } catch (err) {
            // 装载中途失败（主文件语法错误、引用文件装载报错等）：已有部分
            // 谓词进了 user 模块，但正常路径的 absorb 走不到。若此时不记账，
            // 它们就不在 ownedPredicates 里 → 下一次 rebuild 的 abolish 清不掉
            // → 与重装后的子句叠加成重复定义。这里补一次 best-effort 记账。
            try {
                const partial = await engine.listUserPredicates();
                engine.absorbNewPredicates(before, partial);
            } catch {
                /* best-effort：记账失败时仍按原语义上抛原始错误 */
            }
            throw err;
        }
        const after = await engine.listUserPredicates();

        engine.absorbNewPredicates(before, after);
        console.log(
            `[SwiplWorker] 装载完成：before=${before.size} after=${after.length} ` +
            `owned=${engine.ownedPredicates.size} includeFiles=${spec.includeFiles.length}`,
        );
    }
}

function clampMax(v: unknown): number {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        return DEFAULT_MAX_SOLUTIONS;
    }
    return Math.min(Math.floor(v), HARD_MAX_SOLUTIONS);
}

/**
 * 把 timeoutMs 归一为推理步数上限。
 * 非法值（非有限数 / <=0）一律视为「不设超时」，返回 undefined。
 */
function normalizeInferenceLimit(timeoutMs: unknown): number | undefined {
    if (
        typeof timeoutMs !== 'number' ||
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0
    ) {
        return undefined;
    }
    const raw = timeoutMs * INFERENCES_PER_MS;
    return Math.min(
        MAX_INFERENCE_LIMIT,
        Math.max(MIN_INFERENCE_LIMIT, Math.floor(raw)),
    );
}
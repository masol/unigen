import SWIPL from 'swipl-wasm/dist/swipl/swipl-bundle.js';
import type {
    PrologProofNode,
    PrologProofResult,
    PrologProofSolution,
    PrologQueryResult,
    PrologSolution,
    PrologValidationIssue,
    PrologValidationReport,
} from '../types.js';
import type { SwiplWorkerProtocol, SwiplWorkerQueryOptions } from './protocol.js';

/** 加载一个 SWIPL wasm 实例返回的对象。 */
type SWIPLModule = Awaited<ReturnType<typeof SWIPL>>;

interface Instance {
    readonly swipl: SWIPLModule;
    /**
     * 当前知识库所有已加载的 source（用于全量重建）。
     *
     * 每个元素是一段 **可独立加载** 的 prolog 源文本（可以是 0..N 个 clause），
     * 通常通过 `assertClause()`（单 clause）或 `rebuildFrom()`（多 clause）来源。
     */
    sources: string[];
}

/**
 * worker 内的 swipl 实例宿主。
 *
 * 职责：
 *  - 懒加载 / 缓存 swipl wasm 实例（按 key 分）；
 *  - 提供全量 `rebuild`；
 *  - 运行 query / validate / explain。
 *
 * 但本类**不**负责主进程的持久化（DB、写文件、目录维护），这些由
 * 主进程 manager 负责。worker 只消费已经排好的 source。
 */
export class SwiplHost implements SwiplWorkerProtocol {
    private readonly instances = new Map<string, Instance>();

    async ensureInstance(key: string, mainPlSource: string | null): Promise<void> {
        if (this.instances.has(key)) return;

        const swipl = await SWIPL({ arguments: ['-q'] });
        const inst: Instance = { swipl, sources: [] };
        this.instances.set(key, inst);

        if (mainPlSource && mainPlSource.trim().length > 0) {
            await this.applySources(inst, [mainPlSource]);
        }
    }

    async rebuildInstance(key: string, sources: readonly string[]): Promise<void> {
        const inst = this.getInstance(key);
        await this.applySources(inst, sources);
    }

    async query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult> {
        const inst = this.getInstance(key);
        const max = options.maxSolutions;
        const solutions: PrologSolution[] = [];
        let truncated = false;

        const queryObj = inst.swipl.prolog.query(queryText);
        try {
            for (; ;) {
                if (options.once && solutions.length >= 1) break;
                if (max !== undefined && solutions.length >= max) {
                    truncated = true;
                    break;
                }
                const step = queryObj.next();
                const bindingObject = extractBindingResult(step);
                if (!bindingObject) break;
                solutions.push({ bindings: stringifyBindings(bindingObject) });
            }
        } catch (err) {
            // 一些 wasm 实现在"没有更多解"时抛错；若已经拿到解，忽略该错。
            if (solutions.length === 0) {
                throw new Error(
                    `[SwiplWorker] query failed: ${(err as Error)?.message ?? String(err)}`,
                    { cause: err },
                );
            }
        }

        return { solutions, truncated };
    }

    async validate(key: string): Promise<PrologValidationReport> {
        const inst = this.getInstance(key);
        const issues: PrologValidationIssue[] = [];
        try {
            // 全量重载一遍以捕获语法/语义错误
            await this.applySources(inst, inst.sources);
        } catch (err) {
            issues.push({
                severity: 'error',
                message: String((err as Error)?.message ?? err),
            });
        }
        return { ok: issues.length === 0, issues };
    }

    async explain(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologProofResult> {
        // 证明树实现的最低可用版本：与 query 同语义，返回浅层根节点。
        // 完整版可基于 SWI-Prolog 的 prolog_trace_interception/4 或
        // library(prolog_trace) 实现；这是公开文档模糊且 wasm 兼容性不确定
        // 的部分，故意先占位。
        const result = await this.query(key, queryText, options);
        const solutions: PrologProofSolution[] = result.solutions.map(sol => ({
            bindings: sol.bindings,
            tree: {
                functor: '$query',
                arity: 0,
                args: [queryText],
                children: [] as readonly PrologProofNode[],
            },
        }));
        return { solutions, truncated: result.truncated };
    }

    async releaseInstance(key: string): Promise<void> {
        this.instances.delete(key);
    }

    async shutdown(): Promise<void> {
        this.instances.clear();
    }

    // --------------------------------------------------------------------------

    private getInstance(key: string): Instance {
        const inst = this.instances.get(key);
        if (!inst) {
            throw new Error(`[SwiplWorker] 未知实例 key=${key}（必须先调用 ensureInstance）`);
        }
        return inst;
    }

    private async applySources(inst: Instance, sources: readonly string[]): Promise<void> {
        inst.sources = [...sources];
        const joined = inst.sources.join('\n').trim();
        if (joined.length === 0) return;
        await loadPrologSource(inst.swipl, joined);
    }
}

// ----------------------------------------------------------------------------
// 内部工具
// ----------------------------------------------------------------------------

/** 将源文本通过 `open_string` + `load_files` 从内存加载到 user module。 */
async function loadPrologSource(swipl: SWIPLModule, sourceText: string): Promise<void> {
    const escaped = escapePrologString(sourceText);
    // 说明：
    // - 不能用 consult(File) 配合 wasm FS，因为 wasm 里的 FS 是模拟的，
    //   写宿主机临时文件在 wasm 里也未必可见。
    // - `open_string/2` + `load_files(user:Stream, [stream(Stream)])` 是
    //   SWI-Prolog 标准的从内存加载方式。
    const query = `
    setup_call_cleanup(
      open_string(${escaped}, __SwiplSourceStream),
      load_files(user:__SwiplSourceStream, [stream(__SwiplSourceStream)]),
      close(__SwiplSourceStream)
    )
  `;
    swipl.prolog.query(query).once();
}

function escapePrologString(s: string): string {
    // prolog 双引号字符串字面量转义（最小必要）
    return '"' + s
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t')
        + '"';
}

/**
 * 从 `.next()` 的返回值中提取“绑定对象”；
 * 若返回表示 done（`false` / `null` / `{done:true}`），返回 null。
 */
function extractBindingResult(step: unknown): Record<string, unknown> | null {
    if (!step || typeof step !== 'object') return null;
    const obj = step as Record<string, unknown>;
    if ('done' in obj) {
        if (obj.done) return null;
        const value = obj.value;
        return value && typeof value === 'object'
            ? (value as Record<string, unknown>)
            : null;
    }
    return obj;
}

function stringifyBindings(bindings: Record<string, unknown>): Readonly<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(bindings)) {
        out[k] = stringifyTerm(v);
    }
    return out;
}

function stringifyTerm(v: unknown): string {
    if (v === null || v === undefined) return String(v);
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    try {
        return JSON.stringify(v);
    } catch {
        return String(v);
    }
}
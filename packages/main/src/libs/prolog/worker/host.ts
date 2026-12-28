import SWIPL from 'swipl-wasm/dist/swipl/swipl-bundle.js';
import type { PrologQueryResult, PrologSolution } from '../types.js';
import type { SwiplWorkerProtocol, SwiplWorkerQueryOptions } from './protocol.js';

/** 加载一个 SWIPL wasm 实例返回的对象。 */
type SWIPLModule = Awaited<ReturnType<typeof SWIPL>>;

/** 一次查询返回的「变量名 → 值」绑定表（wasm 侧形态：值可能是任意 JS 值）。 */
type Bindings = Record<string, unknown>;

/** 查询结果编码用分隔符（JS 侧与 Prolog 侧必须一致）。 */
const RECORD_SEP = '\u001e';
const FIELD_SEP = '\u001f';
const RECORD_SEP_PROLOG = '\\u001e';
const FIELD_SEP_PROLOG = '\\u001f';

const DEFAULT_MAX_SOLUTIONS = 16;
const HARD_MAX_SOLUTIONS = 256;

/**
 * `swipl-wasm` 的 `prolog.query(text)` 到底要不要在末尾带句点。
 * 创建实例时用 `X = 1` 探测本环境接受哪种写法并缓存；两种都取不到解就
 * 立刻抛错（响亮失败，而不是静默返回空集）。
 */
type GoalDialect = 'dot' | 'bare';

interface Instance {
    readonly swipl: SWIPLModule;
    readonly dialect: GoalDialect;
    sources: string[];
}

/**
 * worker 内的 swipl 实例宿主。
 *
 * 新模型下职责显著缩小：
 *  - 懒加载 / 缓存 swipl wasm 实例（按 key 分）；
 *  - `ensureInstance` / `rebuildInstance`：用 master 给的 source 替换 user 模块；
 *  - `query`：执行 goal 并返回绑定；
 *  - 不负责持久化、不做 clause diff、不做 validate / explain。
 */
export class SwiplHost implements SwiplWorkerProtocol {
    private readonly instances = new Map<string, Instance>();

    async ensureInstance(key: string, source: string | null): Promise<void> {
        if (this.instances.has(key)) return;

        const swipl = await SWIPL({ arguments: ['-q'] });
        const dialect = await detectGoalDialect(swipl);
        const inst: Instance = { swipl, dialect, sources: [] };

        if (source && source.trim().length > 0) {
            // 装载失败时不注册实例：否则后续所有调用都会命中半初始化实例。
            await this.applySources(inst, [source]);
        }

        this.instances.set(key, inst);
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
        const once = options?.once === true;
        const max = once ? 1 : clampMax(options?.maxSolutions);

        const goalSource = String(queryText ?? '').trim().replace(/\.\s*$/, '');
        if (goalSource.length === 0) {
            throw new Error('[SwiplWorker] query 不能为空');
        }

        // 一次性在 Prolog 里完成「解析 goal → 限制解数 → 判截断 → 格式化」。
        // 错误经 catch/3 转成 QErr 文本，由本方法抛出，避免"无解"与"通道异常"
        // 都表现为空结果。
        const res = await runGoalOnce(
            inst,
            buildQueryGoal(escapePrologString(goalSource), max, once),
        );
        if (!res) {
            throw new Error(
                '[SwiplWorker] query 未返回状态变量（连 QStatus 都没有）：' +
                'SWI-Prolog 查询通道异常，无法判断是"无解"还是"失败"。',
            );
        }

        const status = asText(res.QStatus);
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

    /**
     * 用给定 source 列表整体替换当前实例的 user 模块。
     *
     * load_files 是累加语义，必须先清空 user 模块再加载，保证 rebuild 后旧
     * clause 不残留（否则 query 会看到脏数据）。
     */
    private async applySources(inst: Instance, sources: readonly string[]): Promise<void> {
        inst.sources = [...sources];

        await this.clearUserModule(inst);

        const joined = inst.sources.join('\n').trim();
        if (joined.length === 0) return;
        await loadPrologSource(inst, joined);
    }

    /**
     * 清空 user 模块。
     *
     * 用 `current_predicate/1` 枚举 user 里全部谓词，逐个 abolish。
     * 失败时吞异常（user 为空或 wasm 不支持时视为 no-op）。
     */
    private async clearUserModule(inst: Instance): Promise<void> {
        try {
            await runGoalOnce(
                inst,
                'forall(current_predicate(user:Name/Arity), ' +
                'ignore(abolish(user:Name/Arity))), true',
            );
        } catch {
            // user 模块尚无任何谓词、或 wasm 版本不支持 current_predicate/1：
            // 视作 no-op。
        }
    }
}

// ----------------------------------------------------------------------------
// goal 执行（方言自适配）
// ----------------------------------------------------------------------------

function asText(v: unknown): string {
    if (v === null || v === undefined) return '';
    if (typeof v === 'string') return v;
    return String(v);
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * 把 wasm 返回值归一成「绑定表」或「null（无解）」。
 * 兼容三种历史/版本形态：绑定对象、迭代器形态、布尔。
 */
function unwrapBindings(res: unknown): Bindings | null {
    if (res === false || res === null || res === undefined) return null;
    if (res === true) return {};
    if (typeof res !== 'object') return null;

    const obj = res as Bindings;
    if ('done' in obj) {
        if (obj.done) return null;
        const value = obj.value;
        if (value === true) return {};
        return value && typeof value === 'object' ? (value as Bindings) : null;
    }
    return obj;
}

function goalText(goalBody: string, dialect: GoalDialect): string {
    return dialect === 'dot' ? `${goalBody}.` : goalBody;
}

/**
 * 在当前实例的方言下执行一个 goal，取首个解。
 *
 * 失败（无解）返回 null；wasm 抛异常则原样向上抛。
 */
async function runGoalOnce(
    inst: { readonly swipl: SWIPLModule; readonly dialect: GoalDialect },
    goalBody: string,
): Promise<Bindings | null> {
    const query = inst.swipl.prolog.query(goalText(goalBody, inst.dialect));
    const res = await query.once();
    return unwrapBindings(res);
}

const DIALECT_PROBE = 'X = 1';

/**
 * 探测本环境下 `prolog.query(text)` 接受哪种 goal 写法，并顺便做一次引擎自检。
 * 连 `X = 1` 都取不到解说明查询通道不可用，立刻抛出。
 */
async function detectGoalDialect(swipl: SWIPLModule): Promise<GoalDialect> {
    const failures: string[] = [];

    for (const dialect of ['dot', 'bare'] as const) {
        try {
            const res = unwrapBindings(
                await swipl.prolog.query(goalText(DIALECT_PROBE, dialect)).once(),
            );
            if (res && String(res.X) === '1') return dialect;
            failures.push(`${dialect}: 未取到绑定（res=${JSON.stringify(res)}）`);
        } catch (err) {
            failures.push(`${dialect}: ${errorMessage(err)}`);
        }
    }

    throw new Error(
        '[SwiplWorker] SWI-Prolog 引擎自检失败：goal "X = 1" 在两种写法' +
        '（带/不带结束句点）下都取不到解。说明 swipl-wasm 的查询通道在本环境' +
        `不可用，prolog 推理与校验无法工作。详情：${failures.join(' | ')}`,
    );
}

function clampMax(v: unknown): number {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        return DEFAULT_MAX_SOLUTIONS;
    }
    return Math.min(Math.floor(v), HARD_MAX_SOLUTIONS);
}

/**
 * 构造「一次性完成整次查询」的 Prolog goal。
 * 要点：term_string 解析 goal；变量名映射；nb 计数器限制解数并检测截断；
 * 每条解以 RECORD_SEP 开头，于是「无解」=空串、而「一条无绑定解」=一个 RECORD_SEP。
 */
function buildQueryGoal(goalLiteral: string, max: number, once: boolean): string {
    const markTruncated = once ? '' : "nb_setval('$swipl_q_trunc', true),";

    return [
        'catch(',
        '  ( term_string(QGoal, ' + goalLiteral + ', [variable_names(QNames)]),',
        "    nb_setval('$swipl_q_count', 0),",
        "    nb_setval('$swipl_q_trunc', false),",
        '    findall(QLine,',
        '            ( call(QGoal),',
        "              nb_getval('$swipl_q_count', QCount),",
        `              ( QCount < ${max}`,
        '              ->  QCount1 is QCount + 1,',
        "                  nb_setval('$swipl_q_count', QCount1),",
        '                  findall(QKV,',
        '                          ( member(QName=QVal, QNames),',
        "                            format(string(QKV), '~w=~q', [QName, QVal])",
        '                          ),',
        '                          QKVs),',
        `                  atomic_list_concat(QKVs, '${FIELD_SEP_PROLOG}', QLine0),`,
        `                  atomic_list_concat(['${RECORD_SEP_PROLOG}', QLine0], QLine)`,
        '              ;   ' + markTruncated,
        '                  !,',
        '                  fail',
        '              )',
        '            ),',
        '            QLines),',
        "    atomic_list_concat(QLines, '', QOut),",
        "    ( nb_current('$swipl_q_trunc', true) -> QTrunc = true ; QTrunc = false ),",
        '    QStatus = ok',
        '  ),',
        '  QCaught,',
        '  ( QStatus = error,',
        "    QOut = '',",
        '    QTrunc = false,',
        "    format(string(QErr), '~w', [QCaught])",
        '  )',
        ')',
    ].join('\n');
}

function parseBindingLine(line: string): Readonly<Record<string, string>> {
    const bindings: Record<string, string> = {};
    if (line.length === 0) return bindings;

    for (const kv of line.split(FIELD_SEP)) {
        const eq = kv.indexOf('=');
        if (eq > 0) bindings[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
    return bindings;
}

// ----------------------------------------------------------------------------
// 文件加载
// ----------------------------------------------------------------------------

/**
 * 将源文本通过 `open_string` + `load_files` 从内存加载到 user module。
 *
 * 返回 null（无解）视为加载失败并抛错：避免"clause 未加载但 query 空结果"的
 * 静默失败。
 */
async function loadPrologSource(inst: Instance, sourceText: string): Promise<void> {
    const escaped = escapePrologString(sourceText);
    const goalBody =
        'setup_call_cleanup(' +
        `open_string(${escaped}, __SwiplSourceStream), ` +
        'load_files(user:__SwiplSourceStream, [stream(__SwiplSourceStream)]), ' +
        'close(__SwiplSourceStream))';

    const res = await runGoalOnce(inst, goalBody);
    if (!res) {
        throw new Error(
            '[SwiplWorker] load_files 未成功（goal 无解）：clause 源无法被 ' +
            'SWI-Prolog 接受或查询通道异常。',
        );
    }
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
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
    /**
     * 引擎基线：boot + 方言探测完成后 user 模块里的全部谓词。
     * 这些全是 swipl-wasm 自装的 glue（编组/异常/消息辅助，如 exception/3、
     * thread_message_hook/3），一旦被 abolish，所有 goal 执行都会以
     * "autoload loop: Unknown procedure: exception/3" 告终，且语法错误
     * 转储也随之消失。永远不碰。
     */
    engineBaseline: Set<string>;
    /**
     * 我们自己创建的谓词（装载的文件谓词 + prolog_assert 建的动态谓词），
     * 形如 `'name'/arity`（name 经 ~q 渲染，已按 Prolog 语法加引号）。
     * rebuild 时只 abolish 这里记录的。
     */
    ownedPredicates: Set<string>;
}

/**
 * worker 内的 swipl 实例宿主。
 *
 * 职责：
 *  - 懒加载 / 缓存 swipl wasm 实例（按 key 分）；
 *  - `ensureInstance` / `rebuildInstance`：用 master 给的 source 替换知识层；
 *  - `assertClauses` / `retractClauses`：维护会话级动态子句层
 *    （叠加在文件层之上，rebuild 后即清空）；
 *  - `query`：执行 goal 并返回绑定；
 *  - 不负责持久化、不做文件同步（真相源在 master 侧磁盘）。
 *
 * user 模块归属模型（本类核心不变式）：
 *   user 模块 = 引擎基线 glue ∪ 引擎懒装辅助 ∪ 我们的谓词(owned)。
 *   清理只允许触碰 owned，且逐项跳过 thread_local、单项 catch。
 *
 * goal 执行协议（所有自校验 goal 必须遵守）：
 *  - 成功分支显式绑定 `QStatus = ok, QErr = ''`；
 *  - 异常分支由 catch/3 恢复：`QStatus = error` + `format('~w', [QCaught])` 写 QErr；
 *  - swipl-wasm 的 once() 在 goal 失败/读取异常时返回 truthy 空对象（非
 *    false/null），成败必须看 QStatus；也不得依赖「catch 整体失败」做控制流。
 */
export class SwiplHost implements SwiplWorkerProtocol {
    private readonly instances = new Map<string, Instance>();

    async ensureInstance(key: string, source: string | null): Promise<void> {
        if (this.instances.has(key)) return;

        const swipl = await SWIPL({ arguments: ['-q'] });
        const dialect = await detectGoalDialect(swipl);
        const inst: Instance = {
            swipl,
            dialect,
            sources: [],
            engineBaseline: new Set<string>(),
            ownedPredicates: new Set<string>(),
        };

        // 方言探测已经真实跑过一次查询：此刻 user 模块里的谓词全部是引擎
        // 自装的 glue，记为基线，后续任何清理都不得触碰。
        inst.engineBaseline = new Set(await listUserPredicates(inst));
        console.log(
            '[SwiplWorker] 引擎就绪，user 基线 ' + inst.engineBaseline.size +
            ' 个谓词: [' + [...inst.engineBaseline].join(', ') + ']',
        );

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
        const inst = this.getInstance(key);
        const list = sanitizeClauseList(clauses);
        if (list.length === 0) return 0;

        let asserted = 0;
        let before: string[] = [];
        try {
            before = await listUserPredicates(inst);
        } catch {
            // 归属记账失败不影响 assert 本身；后果只是动态层谓词晚一轮被回收。
        }

        // 逐条 assert：某条失败时报错并带上下文，之前已成功的子句保留
        // （增量测试语义下，"半成功 + 明确错误"比"全回滚"更好排查）。
        // 顶层指令在 goal 内显式 throw（见 buildAssertGoal），不再假成功。
        for (const clause of list) {
            await runCheckedGoal(
                inst,
                buildAssertGoal(stripTrailingDot(clause)),
                `assert 失败（子句: ${clause}）`,
            );
            asserted += 1;
        }

        try {
            const after = await listUserPredicates(inst);
            absorbNewPredicates(inst, before, after);
        } catch {
            // 同上：best-effort。
        }
        return asserted;
    }

    async retractClauses(
        key: string,
        targets: readonly string[],
    ): Promise<number> {
        const inst = this.getInstance(key);
        let retracted = 0;
        // retract 只减不增，无需归属记账。
        for (const target of sanitizeClauseList(targets)) {
            const res = await runCheckedGoal(
                inst,
                buildRetractGoal(stripTrailingDot(target)),
                `retract 失败（目标: ${target}）`,
            );
            retracted += Number(res.QCount) || 0;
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

    private getInstance(key: string): Instance {
        const inst = this.instances.get(key);
        if (!inst) {
            throw new Error(`[SwiplWorker] 未知实例 key=${key}（必须先调用 ensureInstance）`);
        }
        return inst;
    }

    /**
     * 用给定 source 列表整体替换知识层。
     *
     * load_files 是累加语义，必须先清掉我们自己的谓词再装载，保证 rebuild
     * 后旧 clause 与动态子句层都不残留（否则 query 会看到脏数据）。
     */
    private async applySources(inst: Instance, sources: readonly string[]): Promise<void> {
        inst.sources = [...sources];

        await this.abolishOwnedPredicates(inst);

        const before = await listUserPredicates(inst);
        const joined = inst.sources.join('\n').trim();
        if (joined.length > 0) {
            await loadPrologSource(inst, joined);
        }
        const after = await listUserPredicates(inst);

        absorbNewPredicates(inst, before, after);
        console.log(
            `[SwiplWorker] 装载完成：before=${before.length} after=${after.length} ` +
            `owned=${inst.ownedPredicates.size}`,
        );
    }

    /**
     * 清理我们自己创建的谓词（文件层 + 动态层）。
     *
     * ⚠️ 绝不 abolish 引擎基线与装载前已存在的谓词：swipl-wasm 自装在
     * user 模块的 glue（如 exception/3）一旦被清，所有 goal 执行都会以
     * autoload loop 告终（曾实际发生）。逐项跳过 thread_local，单项失败
     * 不中断其余；失败项留在 ownedPredicates，下次 rebuild 重试。
     */
    private async abolishOwnedPredicates(inst: Instance): Promise<void> {
        const owned = [...inst.ownedPredicates];
        if (owned.length === 0) return;

        console.log('[SwiplWorker] 清理自有谓词 ' + owned.length + ' 项: [' +
            owned.join(', ') + ']');

        const goal = owned
            .map((pred) =>
                'catch(( \\+ predicate_property(user:' + pred +
                ', thread_local) -> ignore(abolish(user:' + pred +
                ')) ; true ), _, true)')
            .join(', ');
        try {
            await runGoalOnce(inst, goal);
        } catch {
            // best-effort：清理失败不阻塞重载；残余项下次会重试。
        }
    }
}

// ----------------------------------------------------------------------------
// user 模块谓词清单（归属记账用）
// ----------------------------------------------------------------------------

/**
 * 列举 user 模块当前可见的全部谓词，返回 `'name'/arity` 形式字符串数组。
 * name 用 ~q（writeq）渲染：含引号/操作符字符的名字会被正确加引号转义，
 * 输出可直接拼进后续 goal（abolish/predicate_property）。
 *
 * 记录编码与查询解一致：单条记录内 name 与 arity 以 FIELD_SEP 分隔，
 * 记录之间以 RECORD_SEP 连接，QOut 为空串表示 user 模块为空。
 */
async function listUserPredicates(inst: Instance): Promise<string[]> {
    const goalBody =
        'catch(( findall(QLine, ' +
        '( current_predicate(user:N/A), ' +
        `format(string(QLine), '~q${FIELD_SEP}~d', [N, A]) ), QLines), ` +
        `atomic_list_concat(QLines, '${RECORD_SEP}', QOut), ` +
        "QStatus = ok, QErr = '' ), " +
        'QCaught, ' +
        "( QStatus = error, format(string(QErr), '~w', [QCaught]) ))";

    const res = await runCheckedGoal(inst, goalBody, '列举 user 模块谓词失败');

    const out = asText(res.QOut);
    if (out.length === 0) return [];

    const result: string[] = [];
    for (const record of out.split(RECORD_SEP)) {
        const sep = record.indexOf(FIELD_SEP);
        if (sep <= 0) continue;
        const name = record.slice(0, sep);
        const arity = record.slice(sep + 1);
        if (!/^\d+$/.test(arity)) continue;
        result.push(`${name}/${arity}`);
    }
    return result;
}

/**
 * 把 after 相对 before 新增、且不属于引擎基线的谓词记入 ownedPredicates。
 * union 语义：上次清理失败的项不会被覆盖丢失，下次 rebuild 会重试。
 */
function absorbNewPredicates(
    inst: Instance,
    before: string[],
    after: string[],
): void {
    for (const pred of after) {
        if (!before.includes(pred) && !inst.engineBaseline.has(pred)) {
            inst.ownedPredicates.add(pred);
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
 * 把 wasm 返回值归一成「绑定表」或「null（通道完全不可用）」。
 *
 * ⚠️ 实测行为，成败判断不能依赖本函数的真值结果：
 *  - goal 失败 / 读取期异常时，once() 返回 truthy 的空对象 {}（非 false/null），
 *    所以「是否成功」必须检查显式绑定的 QStatus；
 *  - 未绑定的变量会以 JS 对象形态出现在绑定表里（String 化即 [object Object]），
 *    因此 goal 必须在两条分支里都显式绑定 QStatus / QErr。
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
 * 返回 null 仅表示查询通道完全不可用（once() 返回 false/null）；
 * goal 失败/异常时返回的是 truthy 的绑定对象——调用方必须显式检查
 * QStatus，绝不能用「结果是否为空」判断成败。
 * wasm 抛 JS 异常则原样向上抛。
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
 *
 * ⚠️ 括号配平（曾配错导致所有 query 在读取阶段就失败，报
 * "Syntax error: Illegal start of term"）。本函数生成的文本必须严格满足：
 *   catch( ( term_string(...), ..., findall(QLine,
 *           ( call(QGoal), ..., ( QCount < max -> then ; else ) ),
 *           QLines), ..., QStatus = ok, QErr = '' ),
 *          QCaught, ( QStatus = error, ... ) )
 * 即：if-then-else 的括号必须把 then / ; 两个分支都包住、在 fail 之后才闭合；
 * findall 恰好三参；catch 恰好三参。改动任何分支务必重新配平。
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
        // 注意：这里【不】闭合 if-then-else 的括号——它必须同时包住 then 与
        // ; 两个分支，在下方 fail 之后那一行才闭合。曾因在此处多了一个 ")"，
        // 全部 query 死在 SWI 读取阶段。
        '              ;   ' + markTruncated,
        '                  !,',
        '                  fail',
        '              )',
        '            ),',
        '            QLines),',
        "    atomic_list_concat(QLines, '', QOut),",
        "    ( nb_current('$swipl_q_trunc', true) -> QTrunc = true ; QTrunc = false ),",
        '    QStatus = ok,',
        "    QErr = ''",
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
// 动态子句层（assert / retract）
// ----------------------------------------------------------------------------

/** 去掉空行/空白项，并做最小归一。 */
function sanitizeClauseList(lines: readonly string[]): string[] {
    return (lines ?? [])
        .map((line) => String(line ?? '').trim())
        .filter((line) => line.length > 0);
}

/** 末尾句点可有可无（与 query 的容错口径一致）。 */
function stripTrailingDot(text: string): string {
    return text.replace(/\.\s*$/, '');
}

/**
 * 执行一个自校验 goal：goal 内部用 catch/3 把异常转成 QErr 文本，
 * 成功路径显式绑定 QStatus = ok、QErr = ''（绝不能留给未绑定变量）。
 *
 * - goal 整体失败/异常（once() 返回 truthy 空对象）→ 报"未返回 QStatus"；
 * - QStatus = error → 抛错并带回 QErr 中的错误项原文；
 * - 成功 → 返回绑定表。
 */
async function runCheckedGoal(
    inst: { readonly swipl: SWIPLModule; readonly dialect: GoalDialect },
    goalBody: string,
    failLabel: string,
): Promise<Bindings> {
    const res = await runGoalOnce(inst, goalBody);
    if (!res) {
        throw new Error(
            `[SwiplWorker] ${failLabel}: 查询通道异常（未返回状态变量）。`,
        );
    }
    const status = asText(res.QStatus);
    if (status.length === 0) {
        throw new Error(
            `[SwiplWorker] ${failLabel}: goal 未返回 QStatus（整体失败/异常，` +
            '且错误详情丢失）。',
        );
    }
    if (status !== 'ok') {
        throw new Error(
            `[SwiplWorker] ${failLabel}: ${asText(res.QErr) || '(SWI-Prolog 未给出错误详情)'
            }`,
        );
    }
    return res;
}

/**
 * 构造 assert 一条子句的 goal：
 *  - term_string 解析子句文本（变量按普通变量解析，assertz 存入 user 模块）；
 *  - 拒绝顶层指令（`:- Directive` / `?- Directive`）：指令只在文件加载时有意义，
 *    assert 它们没有语义。用 throw 而非 `\+ functor` 静默失败——后者会让
 *    catch 整体失败，被误判成"成功"（见类注释的执行协议）。
 */
function buildAssertGoal(clauseBody: string): string {
    return [
        'catch(',
        '  ( term_string(QClause, ' + escapePrologString(clauseBody) + '),',
        "    ( functor(QClause, ':-', 1) -> throw(directive_clause_not_allowed) ; true ),",
        "    ( functor(QClause, '?-', 1) -> throw(directive_clause_not_allowed) ; true ),",
        '    assertz(user:QClause),',
        '    QStatus = ok,',
        "    QErr = ''",
        '  ),',
        '  QCaught,',
        '  ( QStatus = error,',
        "    format(string(QErr), '~w', [QCaught])",
        '  )',
        ')',
    ].join('\n');
}

/**
 * 构造按模式 retract 的 goal（模式中的变量是通配符）：
 *  - `forall(retract(user:Pat), counter)` 逐条删除全部匹配项；
 *  - nb 计数器统计实际删除数，经 QCount 带回；
 *  - 无匹配 = 零次迭代 = 成功（no-op 语义）；
 *  - 对静态（文件加载的）谓词 retract 会抛 permission_error，转为明确报错
 *    ——文件层的内容应当编辑文件，而不是 retract（否则下次同步会复活）；
 *  - 指令模式显式 throw 拒绝（同 buildAssertGoal）。
 */
function buildRetractGoal(patternBody: string): string {
    return [
        'catch(',
        '  ( term_string(QPat, ' + escapePrologString(patternBody) + '),',
        "    ( functor(QPat, ':-', 1) -> throw(directive_clause_not_allowed) ; true ),",
        "    nb_setval('$swipl_r_count', 0),",
        '    forall(',
        '        ( retract(user:QPat),',
        "          nb_getval('$swipl_r_count', QCount),",
        '          QCount1 is QCount + 1,',
        "          nb_setval('$swipl_r_count', QCount1)",
        '        ),',
        '        true',
        '    ),',
        "    nb_getval('$swipl_r_count', QCount),",
        '    QStatus = ok,',
        "    QErr = ''",
        '  ),',
        '  QCaught,',
        '  ( QStatus = error,',
        "    format(string(QErr), '~w', [QCaught])",
        '  )',
        ')',
    ].join('\n');
}

// ----------------------------------------------------------------------------
// 文件加载
// ----------------------------------------------------------------------------

/**
 * 将源文本通过 `open_string` + `load_files` 从内存加载到 user module。
 *
 * 必须经 catch/3 + QStatus 显式判成败：swipl-wasm 对抛异常的 goal 同样返回
 * truthy 结果，直接 runGoalOnce 会把「加载失败」误判为成功，导致语法错误的
 * .pl 文件被静默装成空知识库。
 */
async function loadPrologSource(inst: Instance, sourceText: string): Promise<void> {
    const escaped = escapePrologString(sourceText);
    const goalBody =
        'catch(' +
        '( setup_call_cleanup(' +
        `open_string(${escaped}, __SwiplSourceStream), ` +
        'load_files(user:__SwiplSourceStream, [stream(__SwiplSourceStream)]), ' +
        'close(__SwiplSourceStream)), ' +
        'QStatus = ok, ' +
        "QErr = '' ), " +
        'QCaught, ' +
        '( QStatus = error, ' +
        "format(string(QErr), '~w', [QCaught]) ) )";

    await runCheckedGoal(
        inst,
        goalBody,
        'load_files 未成功（clause 源无法被 SWI-Prolog 接受或执行异常）',
    );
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
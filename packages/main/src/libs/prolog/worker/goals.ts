// packages/main/src/libs/prolog/worker/goals.ts
import {
    FIELD_SEP_PROLOG,
    RECORD_SEP_PROLOG,
} from './wire.js';

/**
 * Prolog goal 文本构造（纯函数，无引擎依赖）。
 *
 * ⚠️ 全文件的 goal 都要满足「自校验协议」（见 host.ts 类注释）：
 * 成功分支显式绑定 QStatus = ok、QErr = ''；异常分支由 catch/3 恢复为
 * QStatus = error + format(QErr, [QCaught])。
 *
 * ⚠️ 错误项一律用 `~p`（不是 `~w`）渲染。
 * `~w` 是「不引号的 write」：算符 atom 会被插入空格/换行，把本可读的错误项
 * 写成 `context(system: <meta-call> / 1, _1522)` 这种半截断的样子（实测见过），
 * 排查时还得反推原始 term 形状。`~p`（portray）按操作符与引号规则输出，
 * 与 SWI 自身的报错风格一致：`context(system:<meta-call>/1,_1522)`。
 *
 * ⚠️ `~p` 只用于**给人看**的错误文本；需要机器回读的字段（如谓词清单的
 * `~q` 名字）仍用各自原本的格式化，不要一起改。
 */

/** swipl-wasm 的 prolog.query(text) 到底要不要在末尾带句点（方言）。 */
export type GoalDialect = 'dot' | 'bare';

/** 方言探测用探针（见 engine.ts 的 detectGoalDialect）。 */
export const DIALECT_PROBE = 'X = 1';

/** 按方言给 goal 补结束句点。 */
export function goalText(goalBody: string, dialect: GoalDialect): string {
    return dialect === 'dot' ? `${goalBody}.` : goalBody;
}

/** prolog 双引号字符串字面量转义（最小必要）。 */
export function escapePrologString(s: string): string {
    return '"' + s
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r')
        .replace(/\t/g, '\\t')
        + '"';
}

/** 去掉空行/空白项，并做最小归一。 */
export function sanitizeClauseList(lines: readonly string[]): string[] {
    return (lines ?? [])
        .map((line) => String(line ?? '').trim())
        .filter((line) => line.length > 0);
}

/** 末尾句点可有可无（与 query 的容错口径一致）。 */
export function stripTrailingDot(text: string): string {
    return text.replace(/\.\s*$/, '');
}

// ----------------------------------------------------------------------------
// query
// ----------------------------------------------------------------------------

/**
 * 构造「一次性完成整次查询」的 Prolog goal。
 * 要点：term_string 解析 goal；变量名映射；nb 计数器限制解数并检测截断；
 * 每条解以 RECORD_SEP 开头，于是「无解」=空串、而「一条无绑定解」=一个 RECORD_SEP。
 *
 * inferenceLimit 非空时，把 findall 包进 call_with_inference_limit/3：
 * swipl-wasm 构建不含 library(time)，call_with_time_limit/2 不可用；
 * 推理步数上限是当前可用的保底中断手段。超限时 Result 非 true，显式
 * throw，由外层 catch/3 转成 QStatus=error，而不是卡死 worker 线程。
 * 缺省不注入——保持现有行为，不引入新约束。
 *
 * ⚠️ 括号配平（曾配错导致所有 query 在读取阶段就失败，报
 * "Syntax error: Illegal start of term"）。本函数生成的文本必须严格满足：
 *   catch( ( term_string(...), ..., guardedFindall, ..., QStatus = ok, QErr = '' ),
 *          QCaught, ( QStatus = error, ... ) )
 * 其中 guardedFindall 是 findallBlock 或 call_with_inference_limit(..., ...),
 * 外层 if-then-else 的括号必须把 then / ; 两个分支都包住、在 fail 之后才闭合；
 * findall 恰好三参；catch 恰好三参。改动任何分支务必重新配平。
 */
export function buildQueryGoal(
    goalLiteral: string,
    max: number,
    once: boolean,
    inferenceLimit?: number,
): string {
    const markTruncated = once ? '' : "nb_setval('$swipl_q_trunc', true),";

    const findallBlock = [
        'findall(QLine,',
        '        ( call(QGoal),',
        "          nb_getval('$swipl_q_count', QCount),",
        `          ( QCount < ${max}`,
        '          ->  QCount1 is QCount + 1,',
        "              nb_setval('$swipl_q_count', QCount1),",
        '              findall(QKV,',
        '                      ( member(QName=QVal, QNames),',
        "                        format(string(QKV), '~w=~q', [QName, QVal])",
        '                      ),',
        '                      QKVs),',
        `              atomic_list_concat(QKVs, '${FIELD_SEP_PROLOG}', QLine0),`,
        `              atomic_list_concat(['${RECORD_SEP_PROLOG}', QLine0], QLine)`,
        '          ;   ' + markTruncated,
        '              !,',
        '              fail',
        '          )',
        '        ),',
        '        QLines)',
    ].join('\n');

    const guardedFindall = inferenceLimit !== undefined
        ? [
            'call_with_inference_limit((',
            findallBlock,
            `), ${inferenceLimit}, QLimitResult),`,
            '( QLimitResult == true',
            '-> true',
            '; QLimitResult == false',
            '-> throw(query_failed)',
            '; QLimitResult = exception(QException)',
            '-> throw(QException)',
            '; throw(time_limit_exceeded(QLimitResult))',
            ')',
        ].join('\n')
        : findallBlock;

    return [
        'catch(',
        '  ( term_string(QGoal, ' + goalLiteral + ', [variable_names(QNames)]),',
        "    nb_setval('$swipl_q_count', 0),",
        "    nb_setval('$swipl_q_trunc', false),",
        guardedFindall + ',',
        "    atomic_list_concat(QLines, '', QOut),",
        "    ( nb_current('$swipl_q_trunc', true) -> QTrunc = true ; QTrunc = false ),",
        '    QStatus = ok,',
        "    QErr = ''",
        '  ),',
        '  QCaught,',
        '  ( QStatus = error,',
        "    QOut = '',",
        '    QTrunc = false,',
        "    format(string(QErr), '~p', [QCaught])",
        '  )',
        ')',
    ].join('\n');
}

// ----------------------------------------------------------------------------
// assert / retract
// ----------------------------------------------------------------------------

/**
 * 构造 assert 一条子句的 goal：
 *  - term_string 解析子句文本（变量按普通变量解析，assertz 存入 user 模块）；
 *  - 拒绝顶层指令（:- Directive / ?- Directive）：指令只在文件加载时有意义，
 *    assert 它们没有语义。用 throw 而非 \+ functor 静默失败——后者会让
 *    catch 整体失败，被误判成“成功”（见 host.ts 类注释的执行协议）。
 */
export function buildAssertGoal(clauseBody: string): string {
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
        "    format(string(QErr), '~p', [QCaught])",
        '  )',
        ')',
    ].join('\n');
}

/**
 * 构造按模式 retract 的 goal：
 *  - 模式中的变量是通配符；
 *  - 只写头的模式统一展开为 retract(user:(Head :- _))，body 侧通配——
 *    实测确认：retract(H) 等价于 retract(H :- true)，只能删事实，
 *    规则匹配不到，与工具文档“删除全部动态子句”相悖；事实的 clause 视图
 *    是 Head :- true（clause/2 已实测），unify 通配 body 依然成立。
 *    写成完整的 ‘头 ：- 体’ 时按整条子句精确匹配；
 *  - forall(retract(user:QClause), counter) 逐条删除全部匹配项；
 *  - nb 计数器统计实际删除数，经 QCount 带回；
 *  - 无匹配 = 零次迭代 = 成功（no-op 语义）；
 *  - 对静态（文件加载的）谓词 retract 会抛 permission_error，转为明确报错
 *    ——文件层的内容应当编辑文件，而不是 retract（否则下次同步会复活）；
 *  - 指令模式显式 throw 拒绝（同 buildAssertGoal）。
 */
export function buildRetractGoal(patternBody: string): string {
    return [
        'catch(',
        '  ( term_string(QPat, ' + escapePrologString(patternBody) + '),',
        "    ( functor(QPat, ':-', 1) -> throw(directive_clause_not_allowed) ; true ),",
        "    ( functor(QPat, ':-', 2) -> QClause = QPat ; QClause = (QPat :- _) ),",
        "    nb_setval('$swipl_r_count', 0),",
        '    forall(',
        '        ( retract(user:QClause),',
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
        "    format(string(QErr), '~p', [QCaught])",
        '  )',
        ')',
    ].join('\n');
}

/**
 * 构造清理自有谓词的 goal：逐项跳过 thread_local、单项 catch 不中断其余；
 * 失败项由调用方留在 ownedPredicates，下次 rebuild 重试。
 */
export function buildAbolishOwnedGoal(ownedPredicates: readonly string[]): string {
    if (ownedPredicates.length === 0) return 'true';
    return ownedPredicates
        .map((pred) =>
            'catch(( \\+ predicate_property(user:' + pred +
            ', thread_local) -> ignore(abolish(user:' + pred +
            ')) ; true ), _, true)')
        .join(', ');
}

// ----------------------------------------------------------------------------
// user 模块谓词清单
// ----------------------------------------------------------------------------

/**
 * 构造列举 user 模块全部谓词的 goal：findall + current_predicate(user:N/A)，
 * name 经 ~q 渲染（含引号/操作符字符的名字被正确加引号），输出可直接拼进
 * 后续 goal。记录编码与查询解一致：单条记录内 name 与 arity 以 FIELD_SEP
 * 分隔，记录之间以 RECORD_SEP 连接；QOut 为空串表示 user 模块为空。
 * 分隔符在 goal 文本里一律用 PROLOG 转义形式（FIELD_SEP_PROLOG /
 * RECORD_SEP_PROLOG），Prolog 侧解析为与 wire.ts JS 侧相同的原始字符。
 *
 * ⚠️ 这里名字用 `~q` 而不是 `~p`：这条记录是**机器回读**用的（engine 侧
 * `record.slice(0, sep)` 直接当谓词名用），需要引号规范化而非人类可读性。
 */
export function buildListUserPredicatesGoal(): string {
    return (
        'catch(( findall(QLine, ' +
        '( current_predicate(user:N/A), ' +
        `format(string(QLine), '~q${FIELD_SEP_PROLOG}~d', [N, A]) ), QLines), ` +
        `atomic_list_concat(QLines, '${RECORD_SEP_PROLOG}', QOut), ` +
        "QStatus = ok, QErr = '' ), " +
        'QCaught, ' +
        "( QStatus = error, format(string(QErr), '~p', [QCaught]) ))"
    );
}

// ----------------------------------------------------------------------------
// 知识装载
// ----------------------------------------------------------------------------

/**
 * 构造「从虚拟 FS 内的挂载路径装载文件」的 goal。
 *
 * 三个要点：
 *  - load_files/2 第一参数必须是「文件名 atom」，经 atom_string 转换；
 *  - if(true) 必须显式给出：默认 if(not_loaded) 会让第二次装载被静默跳过；
 *  - syntax_errors(error) 必须显式给出：默认 dec10 模式静默跳过错误子句，
 *    error 模式抛 syntax_error 异常，由外层 catch 转成 QErr 显式上抛。
 *
 * 装入路径是虚拟 FS 内的绝对路径（/inline/...）：源文件带目录语义，
 * 文件内的相对加载按 SWI 标准相对该文件所在目录解析。
 */
export function buildLoadFromPathGoal(virtualPath: string): string {
    const escapedPath = escapePrologString(virtualPath);
    return (
        'catch(' +
        `( atom_string(__SwiplSourceFile, ${escapedPath}), ` +
        'load_files(user:__SwiplSourceFile, [if(true), syntax_errors(error)]), ' +
        'QStatus = ok, ' +
        "QErr = '' ), " +
        'QCaught, ' +
        "( QStatus = error, format(string(QErr), '~p', [QCaught]) ) )"
    );
}

/**
 * 构造「从内存文本装载」的 goal（FS 完全不可用时的兜底路径）。
 *
 * ⚠️ load_files/2 的第一个参数必须是「文件名 atom」，绝不能是 stream。
 * 曾实际发生：`load_files(user:StreamVar, [stream(StreamVar)])` 把 stream 项
 * 当成文件名传入，所有非空文件加载必报
 * error(type_error(atom, <stream>...))（空文件因内容为空跳过加载，反而“正常”）。
 *
 * 文件名来源：虚拟名（仅用于 source_file/1、错误信息与装载簿记，不要求磁盘
 * 上存在）。注意无论哪种形态都必须是 atom：文件名经 atom_string 由字符串
 * 字面量在 Prolog 侧转成 atom，避免手写引号转义的歧义（不带引号的 `__xxx`
 * 在 SWI 中解析为变量，不是 atom）。
 */
export function buildLoadFromStreamGoal(
    sourceText: string,
    sourceName: string,
): string {
    const escaped = escapePrologString(sourceText);
    const escapedPath = escapePrologString(sourceName);
    return (
        'catch(' +
        '( setup_call_cleanup(' +
        `open_string(${escaped}, __SwiplSourceStream), ` +
        `( atom_string(__SwiplSourceFile, ${escapedPath}), ` +
        'load_files(user:__SwiplSourceFile, ' +
        '[stream(__SwiplSourceStream), if(true), syntax_errors(error)]) ), ' +
        'close(__SwiplSourceStream)), ' +
        'QStatus = ok, ' +
        "QErr = '' ), " +
        'QCaught, ' +
        "( QStatus = error, format(string(QErr), '~p', [QCaught]) ) )"
    );
}

// ----------------------------------------------------------------------------
// multifile 声明（跨文件谓词合并的预声明）
// ----------------------------------------------------------------------------

/**
 * 构造「提前声明 multifile 谓词」的 goal。
 *
 * 为什么需要：跨文件定义的谓词必须在装载任何定义文件之前就声明为 multifile。
 * SWI 在第二个文件定义同一谓词时若尚未声明 multifile，会把第一个文件的子句
 * 按跨文件重定义整体覆盖掉；等到主文件里的 `:- multifile p/n.` 在 load_files
 * 主文件时执行已经太晚，先装载文件的子句已被静默丢弃。
 *
 * indicators 格式：`name/arity` 或 `name//arity`（DCG），与 refs.ts 的
 * directiveMultifileIndicators 输出一致。
 */
export function buildDeclareMultifileGoal(indicators: readonly string[]): string {
    if (indicators.length === 0) return 'true';

    const calls = indicators
        .map((indicator) => {
            const m = /^(.+?)(\/\/|\/)(\d+)$/.exec(indicator);
            if (!m) return null;
            return `multifile(${quotePrologAtom(m[1])}${m[2]}${m[3]})`;
        })
        .filter((call): call is string => call !== null);

    if (calls.length === 0) return 'true';

    return [
        'catch(',
        `  ( ${calls.join(', ')},`,
        '    QStatus = ok,',
        "    QErr = ''",
        '  ),',
        '  QCaught,',
        '  ( QStatus = error,',
        "    format(string(QErr), '~p', [QCaught])",
        '  )',
        ')',
    ].join('\n');
}

/** 把 atom 名转成 Prolog 单引号 atom（仅简单 atom 不加引号）。 */
function quotePrologAtom(name: string): string {
    if (/^[a-z][A-Za-z0-9_]*$/.test(name)) return name;
    return "'" + name.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'";
}
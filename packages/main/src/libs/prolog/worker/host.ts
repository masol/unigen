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
     * 通常通过 `ensureInstance`（初始加载）或 `rebuildInstance`（全量 rebuild）来源。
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
                    // 多探一次：只有确实还存在下一个解时才算截断。
                    // 否则"解数恰好等于 maxSolutions"会误报 truncated=true。
                    const probe = queryObj.next();
                    truncated = extractBindingResult(probe) !== null;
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

    async validate(
        key: string,
        sources?: readonly string[],
    ): Promise<PrologValidationReport> {
        const inst = this.getInstance(key);
        const issues: PrologValidationIssue[] = [];

        // 目标源：调用方显式传入时以它为候选（assertClauses 的验证主路径）；
        // 否则用 worker 已持有的 inst.sources（SwiplInstance.validate 等场景）。
        //
        // applySources 内部会把 inst.sources 更新为传入值，因此即便校验
        // 失败（加载报错走 catch），inst.sources 也会被刷新为候选 —— 上层
        // 失败路径会调 rollback 重建回 `this.clauses`（见 instance.ts 的
        // `#rollbackWorkerToCurrent`）。
        const targetSources = sources !== undefined ? sources : inst.sources;

        // ── 1a. 装告警采集钩子（与下面的 load 分两个 try） ──
        //
        // ⚠️ 为什么必须隔离：
        //
        // hook 装载（`nb_setval/2` + `asserta/1`）与"clause 源 load 失败"
        // 是**两件完全不同的事**。旧实现把两者塞进同一个 try，一旦 hook
        // 装不上（wasm 版本不支持、`asserta/1` 受限等），就会掉进 catch，
        // 被当成 clause 语法错误：
        //   · 推出一条 severity='error' → validation.ok=false；
        //   · assertClauses 走**原子回滚**分支（accepted 恒为空）；
        //   · LLM 每次提交都被拒，且文案是 nb_current/2 之类与它写的
        //     clause 毫无关系的内容，无法自助修正。
        // 结果是 prolog_assert 在那种环境下**永久不可用**。
        //
        // 隔离后：hook 装不上只降级为"不收集 warning"，load / 校验主路径
        // 照常执行。warning 属于增强（见 prepareValidationHooks 注释），
        // 没有任何 error 语义依赖它。
        //
        // ⚠ 时序：仍必须在 applySources 之前 —— 产生 warning 的是 load
        // 阶段。applySources 内的 clearUserModule 已排除 message_hook/3，
        // 所以紧接着的 clear 不会把刚装的 hook 拔掉。
        let hooksReady = false;
        try {
            // await：与 loadPrologSource 同理由 —— 确保 asserta 在 load
            // 之前真正落定，不依赖 swipl-wasm 的同步执行细节。
            await inst.swipl.prolog.query(prepareValidationHooks()).once();
            hooksReady = true;
        } catch (err) {
            console.warn(
                '[SwiplWorker] 告警采集钩子装载失败（降级为不收集 warning）:',
                (err as Error)?.message ?? String(err),
            );
        }

        // ── 1b. 语法 / 语义校验：全量重新应用一次 source 列表 ──
        try {
            await this.applySources(inst, targetSources);
            if (hooksReady) {
                const warnings = collectValidationWarnings(inst.swipl);
                for (const w of warnings) {
                    issues.push({
                        severity: 'warning',
                        message: w.message,
                        ...(w.source !== undefined ? { source: w.source } : {}),
                    });
                }
            }
        } catch (err) {
            // 2. 加载失败：定位出具体的 clause 源片段，用于给 LLM 提供 source 提示。
            //    `load_files` 报错时通常以 error(existence_error(...), ...) 或
            //    syntax_error(...) 形式抛出；我们不再解析 SWI term —— 只要
            //    "哪一条 source 触发了失败"作为 source 提供给 LLM 就足够自助修正。
            const message = String((err as Error)?.message ?? err);
            const failing = await this.locateFailingSources(inst, targetSources);

            issues.push({
                severity: 'error',
                message,
                ...(failing.source !== undefined ? { source: failing.source } : {}),
            });

            // 3. 若 discover 出了多个"各自单独就非法"的候选 source，
            //    一并报出以便 LLM 定位到具体的 clause。
            for (const s of failing.others) {
                issues.push({
                    severity: 'warning',
                    message: `可能相关的 clause（与失败同批）：${truncate(s, 200)}`,
                    source: truncate(s, 200),
                });
            }
        }

        const ok = issues.every(i => i.severity !== 'error');
        return { ok, issues };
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

    /**
     * 用给定 source 列表**整体替换**当前实例的 clause 池。
     *
     * 背景（关键 bug 修复）：SW-Prolog 的 `load_files` 是**累加**语义，
     * 对同一 user 模块的重复加载不会自动清旧定义；若只在 applySources 里
     * 反复 load，则 rebuildInstance 后旧 clause 仍然生效，verify 会看到
     * 脏数据，且 rollback 语义（"没写入"）也被破坏。
     *
     * 修复：先用 `clearUserModule` 遍历并 abolish 掉 user 模块里所有谓词，
     * 再加载新 source。
     *
     * 该清空语义仅针对 user 模块中的 clause（`user:_` = 用户提交的所有
     * 事实/规则）；库谓词（builtin / swipl）不受影响。
     *
     * ⚠️ 必须排除 `message_hook/3`：它是 validate 期间由
     * `prepareValidationHooks` 挂在 user 模块上的告警采集钩子；若不排除，
     * 每次 validate 的 `clearUserModule` 都会把它 abolish —— 而
     * `prepareValidationHooks` 里的幂等守卫（`nb_current('$swipl_validation_hook', _)`
     * 挡住后续 re-assert）让 hook 从此永久消失，warnings 从第一次起就
     * 再也收集不到。这是本轮审查发现的**首要 bug**，也是引入排除逻辑
     * 的直接动机。
     */
    private async applySources(inst: Instance, sources: readonly string[]): Promise<void> {
        inst.sources = [...sources];

        // 1. 先清空 user 模块（保证"替换"而非"累加"）。
        await this.clearUserModule(inst.swipl);

        // 2. 再加载新 source。
        const joined = inst.sources.join('\n').trim();
        if (joined.length === 0) return;
        await loadPrologSource(inst.swipl, joined);
    }

    /**
     * 清空 user 模块（用于 rebuild 的"替换"语义）。
     *
     * 实现：用 `current_predicate/1` 枚举 user 里全部谓词（谓词指示器
     * 为 Name/Arity 形式），逐个 `abolish(user:Name/Arity)`，但**跳过**
     * `message_hook/3`（见 applySources 注释）。
     *
     * 相较原先 `forall(abolish(user:F/A), true)` 的两处修复：
     *
     *  - **原实现从未真正执行 abolish**：`abolish(user:F/A)` 时 F/A 未绑定
     *    → SWI 抛 `instantiation_error` → 被 catch 吞掉。于是"先清空再 load"
     *    的替换语义从未生效 —— 因为 `load_files` 是累加语义，每次 rebuild
     *    / validate 都会向 user 模块不断追加新 clause；重复写入或 replace
     *    时旧 clause 与旧 functor 会持续累积，逐渐涌现"重定义"告警噪音，
     *    甚至让 verify 看到已被替换的脏数据。这是 bug 1 的第二重动机。
     *
     *  - **不能简单修成有效 abolish 而不排除 message_hook**：一旦清空真的做
     *    了，validate 前刚装好的 `message_hook/3` 就会被连根拔除（bug 1 的
     *    第一重动机）。两者必须同时修复 —— 既"让 abolish 真正生效"，
     *    又"保留 hook"。
     *
     * 说明：
     *  - `current_predicate(user:Name/Arity)` 只列出 user 模块内**已定义**
     *    的谓词（包括 `load_files` 加载的 static 谓词 —— "已定义"等同于
     *    "current"）；因此对重定义、旧 clause 残留的清理是完备的。
     *  - 谓词指示器形态避免构造 head：SWI 的 `abolish/1` 接受
     *    `Name/Arity` 或 `Module:Name/Arity`，不接受 clause head 形式；
     *    用 `current_predicate` 枚举天然产出前者，无需 `=..` 变换。
     *  - 每个谓词的 abolish 独立 try（由 `ignore/1` 兜底）—— 某一个谓词
     *    abolish 失败（如被保留为 internal predicate）不阻断其它清理。
     *
     * 失败时吞异常：清空本身失败（极少见，例如 user 模块还没加载过）不应
     * 阻断后续 load —— 若 user 里本来就空，清空是 no-op；若失败导致
     * clear 不完全，下一轮 clear / load 会继续尝试。
     */
    private async clearUserModule(swipl: SWIPLModule): Promise<void> {
        try {
            swipl.prolog
                .query(
                    'forall(current_predicate(user:Name/Arity), ' +
                    '( Name/Arity \\= message_hook/3, ' +
                    '  ignore(abolish(user:Name/Arity)) ' +
                    ')), true',
                )
                .once();
        } catch {
            // user 模块尚无任何谓词、或 wasm 版本不支持 current_predicate/1：
            // 视作 no-op（无谓词可清 / 清不掉不阻断后续 load）。
        }
    }

    /**
     * 逐条重放 source，找出触发加载失败的那一条。
     *
     * 做法：
     *   1. 清空 user；
     *   2. 逐条单独 load：单独 load 失败的那条即"本身非法"，作为 `source`
     *      回给上层（第一条失败进 `source`，其余进 `others`）；
     *   3. 若所有 source 单独 load 都能过（属于"只有合到一起才失败"的
     *      跨条冲突），`source` 为 undefined，`others` 为空 —— 此时上层只有
     *      error message 一条线索，由 LLM 通读整批 clause 自行排查。
     *
     * 说明：`others` **不**在"全部单独成功"时把整批 source 都塞进去 ——
     * 否则几百条 clause 的库每次失败都会把 issues 刷满，反而淹没真正的
     * error。
     *
     * 目标不是精准定位（SWI 的 error 上下文不总带源），只是**给出足够
     * 的候选线索**——LLM 有能力读一遍就能定位。
     *
     * ⚠️ 状态副作用：本方法结束时 worker 处于"部分 source 已加载 / 部分
     * 失败跳过"的中间态。上层（`validate` 的调用方）必须显式 rollback 或
     * 重新 load 才能恢复 —— 当前唯一调用方是 `SwiplInstanceImpl.#validateCandidate`
     * 的失败分支，上层 `assertClauses` 会通过 `#rollbackWorkerToCurrent()`
     * 把 worker 重载回 `this.clauses` 状态。
     */
    private async locateFailingSources(
        inst: Instance,
        sources: readonly string[],
    ): Promise<{ source?: string; others: string[] }> {
        if (sources.length === 0) return { others: [] };

        await this.clearUserModule(inst.swipl);

        // 单条 source 都是单独可加载的合法片段 → 冲突必是跨条的；
        // 反之必有一条"单独"就加载不上。
        const others: string[] = [];
        let primary: string | undefined;

        for (const s of sources) {
            try {
                await loadPrologSource(inst.swipl, s);
            } catch {
                // 单独 load 失败 = 这条本身就非法
                if (primary === undefined) {
                    primary = s;
                } else {
                    others.push(s);
                }
            }
        }

        return { source: primary, others };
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
    // 必须 await：load_files 内部可能触发异步编译/告警，立即返回 query.once()
    // 会让 validate 读到未完成的 load 状态。
    await swipl.prolog.query(query).once();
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
 * 准备 SWI 侧的告警采集钩子。
 *
 * 在 validate 期间把 SWI 编译/加载期的 message 分流到一个全局 list，避免
 * 直接打到 stderr（wasm 里 stderr 也不一定能看到）。之后由
 * `collectValidationWarnings` 读出，转成 issues。
 *
 * 关键点：
 *  - `message_hook(Term, Kind, Lines)`：SWI 常规消息 intercept 点；
 *    `Kind` 为 `error | warning | informational | silent` 之一。
 *  - `nb_current('$swipl_validation_hook', _)` 做幂等守卫：同一 SWI 实例
 *    只 assert 一次 message_hook，避免多次 validate 后 hook 累积导致
 *    warning 被重复收集。
 *  - `nb_setval('$swipl_validation_warnings', [])`：每次 validate 都重置
 *    warns list（即便 hook 只装一次）。
 *  - 仅捕获 `Kind = warning`（error 由加载抛错另行处理）。
 *  - 若 wasm 版本不支持这些谓词，`prepareValidationHooks`/`collect` 会抛错，
 *    上层（validate）的 try 把它降级为"不收集 warning"（见 validate 的
 *    1a 段注释）—— warning 属于增强，失败/不支持不影响 error 主路径。
 *
 * ⚠️ 幂等守卫的前提是 **`message_hook/3` 不被 `clearUserModule` 清掉** ——
 * 见 `clearUserModule` 的排除逻辑。若该前提破坏，后续 validate 会因"守卫
 * 说 hook 已装，但事实上已被清掉"而完全失去告警采集能力（bug 1 的直接
 * 后果）。两处逻辑互相耦合，任何改动需配对审查。
 */
function prepareValidationHooks(): string {
    return `
    nb_setval('$swipl_validation_warnings', []),
    ( nb_current('$swipl_validation_hook', _) ->
        true
    ;   nb_setval('$swipl_validation_hook', true),
        asserta((user:message_hook(_Term, warning, Lines) :-
            (
                nb_current('$swipl_validation_warnings', Current),
                append(Current, [Lines], Next),
                nb_setval('$swipl_validation_warnings', Next),
                fail   % 让 SWIPL 继续走默认处理，不吞掉告警
            ) -> true ; true
        ))
    )
    `;
}

/**
 * 读回 `prepareValidationHooks` 收集的告警列表，转换为
 * `{ message, source? }` 结构。
 *
 * 实现分两步（都在 SWI 侧完成，JS 只拉一次结果）：
 *   1. 把 `'$swipl_validation_warnings'` 里的每条 `Lines` 转成文本，
 *      assertz 到临时谓词 `user:'$swipl_validation_msg'/1`；
 *   2. `findall/3` 取出并 `retractall` 清理。
 *
 * 鲁棒性（本轮修复）：
 *  - `Lines` 的元素未必全是原子（SWI 的 message line 可能是 `Format-Args`
 *    这类复合项），`atomic_list_concat/3` 会抛异常。旧实现没有 `catch`，
 *    只要有一条 warning 的 Lines 含复合项，**整批 warning 全部丢失**
 *    （外层 catch 直接返回空数组）。这里改成逐条 `catch/3` 降级到
 *    `term_string/2`，保证"读不出格式也得把文本吐出来"。
 *  - `findall/3` 作用在可能尚未定义的 `user:'$swipl_validation_msg'/1` 上，
 *    在 `unknown` 默认为 error 时可能抛 existence_error；再包一层
 *    `catch/3` 兜底（无告警 → 空列表）。
 *  - 顺带删掉了旧实现里第一段"死代码"：它 `assertz(temp_warning(S))`，
 *    然后把 query 结果 `void q` 丢掉 —— 既无产出，又把 `temp_warning/1`
 *    残留进了 user 模块（污染 clause 池）。
 *
 * ⚠️ best-effort：wasm 内的 list 遍历 / catch 行为有限，若失败一律返回
 * 空数组（降级，不阻断 error 主路径）。
 */
function collectValidationWarnings(swipl: SWIPLModule): Array<{
    message: string;
    source?: string;
}> {
    const out: Array<{ message: string; source?: string }> = [];

    try {
        swipl.prolog
            .query(
                `nb_current('$swipl_validation_warnings', Ws), ` +
                `forall(member(W, Ws), ` +
                `( catch(atomic_list_concat(W, '', S), _, term_string(W, S)), ` +
                `  format(atom(M), '~w', [S]), ` +
                `  assertz(user:'$swipl_validation_msg'(M)) ))`,
            )
            .once();

        const q = swipl.prolog.query(
            `catch(findall(M, user:'$swipl_validation_msg'(M), Ms), _, Ms = []), ` +
            `retractall(user:'$swipl_validation_msg'(_))`,
        );
        const step = q.next();
        const obj = extractBindingResult(step);
        if (obj && Array.isArray(obj.Ms)) {
            for (const m of obj.Ms) {
                out.push({ message: String(m) });
            }
        }
    } catch {
        // wasm 中若 `nb_current/2` 不支持或遍历异常，直接返回（降级）。
    }

    // 清理 user 里可能残留的临时谓词（best-effort）。
    try {
        swipl.prolog.query(`retractall(user:'$swipl_validation_msg'(_))`).once();
    } catch {
        /* ignore */
    }

    return out;
}

function truncate(s: string, max: number): string {
    return s.length <= max ? s : s.slice(0, max) + '…';
}

/**
 * 从 `.next()` 的返回值中提取"绑定对象"；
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
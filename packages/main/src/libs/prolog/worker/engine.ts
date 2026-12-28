// packages/main/src/libs/prolog/worker/engine.ts
import nodePath from 'node:path';
import SWIPL from 'swipl-wasm/dist/swipl/swipl-bundle.js';
import { errorMessage } from './errors.js';
import {
    buildAbolishOwnedGoal,
    buildListUserPredicatesGoal,
    buildLoadFromPathGoal,
    buildLoadFromStreamGoal,
    DIALECT_PROBE,
    goalText,
    type GoalDialect,
} from './goals.js';
import {
    asText,
    FIELD_SEP,
    RECORD_SEP,
    unwrapBindings,
    type Bindings,
} from './wire.js';

/** 加载一个 SWIPL wasm 实例返回的对象。 */
export type SWIPLModule = Awaited<ReturnType<typeof SWIPL>>;

/** Emscripten 文件系统最小接口（按实际用到的成员声明，不引入额外类型依赖）。 */
interface WasmFS {
    mkdir(path: string): void;
    mount(fs: unknown, opts: { readonly root: string }, mountPoint: string): void;
    analyzePath(path: string): { readonly exists: boolean };
}

/**
 * NODEFS 项目根挂载点（虚拟 FS 内的固定路径）。
 *
 * 每个 swipl wasm Module 拥有独立虚拟 FS，挂载点互不冲突，可固定同名。
 * 不直接覆盖 `/`：swipl 引擎自身的 boot 数据与自装库位于 MEMFS 根下，
 * 覆盖 / 会把引擎打挂；挂到子路径不影响文件内的相对加载（相对解析发生在
 * 挂载树内，见 goals.ts 的 buildLoadFromPathGoal）。
 */
export const PROJECT_MOUNT_POINT = '/prj';

/** 装载一份知识的输入。 */
export interface EngineLoadSpec {
    /** .pl 真实文件绝对路径。 */
    readonly realPath: string;
    /** 行内回退源文本（仅未挂载时使用）；null 表示空知识库。 */
    readonly inlineSource: string | null;
}

/**
 * 无真实文件路径时 load_files 使用的虚拟源文件名（行内装载降级路径）。
 * 仅用于 source_file/1、错误信息与装载簿记，不要求磁盘上存在。
 */
const VIRTUAL_SOURCE_NAME = '__swipl_session_source';

/**
 * 单个 swipl wasm 引擎（对应一个 Prolog 实例）。
 *
 * 职责：
 *  - 初始化 wasm Module 并探测 goal 方言；
 *  - 用 NODEFS 把项目根挂载进虚拟 FS（挂载后文件内的相对加载可用）；
 *  - goal 执行原语（runGoal / runChecked）；
 *  - 知识装载：优先 load_files 挂载路径；未挂载退回 open_string 行内装载；
 *  - user 模块归属记账（engineBaseline / ownedPredicates）与清理。
 *
 * user 模块归属模型（本类核心不变式）：
 *   user 模块 = 引擎基线 glue ∪ 引擎懒装辅助 ∪ 我们的谓词(owned)。
 *   清理只允许触碰 owned，且逐项跳过 thread_local、单项 catch。
 */
export class SwiplEngine {
    readonly swipl: SWIPLModule;
    readonly dialect: GoalDialect;

    /** 创建引擎时传入的真实项目根（NODEFS 挂载源）；null 表示未提供。 */
    private readonly projectRoot: string | null;

    /** 虚拟 FS 内的实际挂载点；未挂载为 null。 */
    private readonly mountedRoot: string | null;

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
    readonly ownedPredicates: Set<string>;

    private constructor(
        swipl: SWIPLModule,
        dialect: GoalDialect,
        projectRoot: string | null,
        mountedRoot: string | null,
    ) {
        this.swipl = swipl;
        this.dialect = dialect;
        this.projectRoot = projectRoot;
        this.mountedRoot = mountedRoot;
        this.engineBaseline = new Set();
        this.ownedPredicates = new Set();
    }

    /**
     * 创建并初始化一个引擎实例：启动 wasm Module、挂载项目根（可用时）、
     * 探测 goal 方言、记录引擎基线。
     *
     * 挂载失败不致命：打 warn 后降级为行内装载（文件内相对加载不可用），
     * 其余功能照常。
     */
    static async create(basePath: string | null): Promise<SwiplEngine> {
        const swipl = await SWIPL({ arguments: ['-q'] });

        let mountedRoot: string | null = null;
        if (basePath) {
            mountedRoot = mountProjectRoot(swipl, basePath);
        }

        const engine = new SwiplEngine(
            swipl,
            await detectGoalDialect(swipl),
            basePath,
            mountedRoot,
        );

        // 方言探测已经真实跑过一次查询：此刻 user 模块里的谓词全部是引擎
        // 自装的 glue，记为基线，后续任何清理都不得触碰。
        engine.engineBaseline = new Set(await engine.listUserPredicates());
        console.log(
            '[SwiplWorker] 引擎就绪，user 基线 ' + engine.engineBaseline.size +
            ' 个谓词' +
            (mountedRoot
                ? `（项目根已挂载：${engine.projectRoot} → ${mountedRoot}）`
                : '（未挂载项目根，行内装载模式，文件内相对加载不可用）'),
        );
        return engine;
    }

    // --------------------------------------------------------------------------
    // goal 执行原语
    // --------------------------------------------------------------------------

    /**
     * 在当前实例的方言下执行一个 goal，取首个解。
     *
     * 返回 null 仅表示查询通道完全不可用（once() 返回 false/null）；
     * goal 失败/异常时返回的是 truthy 的绑定对象——调用方必须显式检查
     * QStatus，绝不能用「结果是否为空」判断成败。
     * wasm 抛 JS 异常则原样向上抛。
     */
    async runGoal(goalBody: string): Promise<Bindings | null> {
        const query = this.swipl.prolog.query(goalText(goalBody, this.dialect));
        // ⚠️ swipl-wasm 的 Query.once() 类型声明返回 unknown（运行时是
        // Promise），不能直接链 .then()（TS2571）；按原实现 await 后再归一。
        const res = await query.once();
        return unwrapBindings(res);
    }

    /**
     * 执行一个自校验 goal：goal 内部用 catch/3 把异常转成 QErr 文本，
     * 成功路径显式绑定 QStatus = ok、QErr = ''（绝不能留给未绑定变量）。
     *
     * - goal 整体失败/异常（once() 返回 truthy 空对象）→ 报“未返回 QStatus”；
     * - QStatus = error → 抛错并带回 QErr 中的错误项原文；
     * - 成功 → 返回绑定表。
     */
    async runChecked(goalBody: string, failLabel: string): Promise<Bindings> {
        const res = await this.runGoal(goalBody);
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

    // --------------------------------------------------------------------------
    // user 模块谓词清单（归属记账用）
    // --------------------------------------------------------------------------

    /**
     * 列举 user 模块当前可见的全部谓词，返回 `'name'/arity` 形式字符串数组。
     * name 用 ~q（writeq）渲染：含引号/操作符字符的名字会被正确加引号转义，
     * 输出可直接拼进后续 goal（abolish/predicate_property）。
     * goal 文本见 goals.ts 的 buildListUserPredicatesGoal；记录编码见 wire.ts。
     */
    async listUserPredicates(): Promise<string[]> {
        const res = await this.runChecked(
            buildListUserPredicatesGoal(),
            '列举 user 模块谓词失败',
        );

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
     * before 用 Set：避免谓词量大时 O(n²) 的 includes 扫描。
     */
    absorbNewPredicates(
        before: ReadonlySet<string>,
        after: readonly string[],
    ): void {
        for (const pred of after) {
            if (!before.has(pred) && !this.engineBaseline.has(pred)) {
                this.ownedPredicates.add(pred);
            }
        }
    }

    /**
     * 清理我们自己创建的谓词（文件层 + 动态层）。
     *
     * ⚠️ 绝不 abolish 引擎基线与装载前已存在的谓词：swipl-wasm 自装在
     * user 模块的 glue（如 exception/3）一旦被清，所有 goal 执行都会以
     * autoload loop 告终（曾实际发生）。逐项跳过 thread_local，单项失败
     * 不中断其余；失败项留在 ownedPredicates，下次 rebuild 重试。
     */
    async abolishOwnedPredicates(): Promise<void> {
        const owned = [...this.ownedPredicates];
        if (owned.length === 0) return;

        console.log('[SwiplWorker] 清理自有谓词 ' + owned.length + ' 项: [' +
            owned.join(', ') + ']');

        try {
            await this.runGoal(buildAbolishOwnedGoal(owned));
        } catch {
            // best-effort：清理失败不阻塞重载；残余项下次会重试。
        }
    }

    // --------------------------------------------------------------------------
    // 知识装载
    // --------------------------------------------------------------------------

    /**
     * 装载一份知识：
     *  - 已挂载项目根（NODEFS）：把真实路径换算为虚拟 FS 内的挂载路径，
     *    先用 FS.analyzePath 探测存在性，再直接 load_files 挂载路径——
     *    源文件带目录语义，文件内的相对加载（consult('utils.pl') 等）
     *    按 SWI 标准相对该文件所在目录解析，命中挂载树内的真实文件。
     *  - 未挂载：退回 master 下发的行内源文本（open_string + load_files），
     *    行为与本功能引入前完全一致。
     *
     * 挂载模式下主文件「不存在」用 analyzePath 先探测，而不是靠
     * load_files 的 existence_error 判定——后者与「主文件内相对加载缺失」
     * 错误形态相同、无法可靠区分；探测为不存在即按空知识库跳过装载
     * （与 master 侧 ENOENT=空内容语义一致）。
     * analyzePath 本身不可用时按存在处理，交给 load_files 给出权威错误。
     */
    async loadKnowledge(spec: EngineLoadSpec): Promise<void> {
        if (this.mountedRoot !== null) {
            const virtualPath = this.toVirtualPath(spec.realPath);
            if (virtualPath === null) {
                throw new Error(
                    `[SwiplWorker] 文件 ${spec.realPath} 不在已挂载的项目根 ` +
                    `${this.projectRoot} 内，无法按挂载路径装载。`,
                );
            }
            if (!this.virtualExists(virtualPath)) {
                // 主文件缺失：视为空知识库（与 master 侧 ENOENT 语义一致）。
                return;
            }
            await this.runChecked(
                buildLoadFromPathGoal(virtualPath),
                `load_files 未成功（挂载路径: ${virtualPath}）`,
            );
            return;
        }

        const inline = spec.inlineSource;
        if (inline === null || inline.trim().length === 0) return;
        await this.runChecked(
            buildLoadFromStreamGoal(inline, VIRTUAL_SOURCE_NAME),
            'load_files 未成功（clause 源无法被 SWI-Prolog 接受或执行异常）',
        );
    }

    /**
     * 把真实绝对路径换算为虚拟 FS 内的挂载路径；不在项目根内返回 null。
     * Windows 下真实路径用反斜杠，虚拟 FS 内统一为正斜杠。
     */
    private toVirtualPath(realPath: string): string | null {
        if (this.projectRoot === null) return null;

        const rel = nodePath.relative(this.projectRoot, realPath);
        if (!rel || rel.startsWith('..') || nodePath.isAbsolute(rel)) return null;

        const relPosix = nodePath.sep === '\\'
            ? rel.split(nodePath.sep).join('/')
            : rel;
        return `${PROJECT_MOUNT_POINT}/${relPosix}`;
    }

    private virtualExists(virtualPath: string): boolean {
        try {
            const fs = (this.swipl as unknown as { FS?: WasmFS }).FS;
            if (!fs) return true;
            return fs.analyzePath(virtualPath).exists;
        } catch {
            return true;
        }
    }
}

// ----------------------------------------------------------------------------
// NODEFS 挂载与引擎自检
// ----------------------------------------------------------------------------

/**
 * 用 Emscripten NODEFS 把真实目录挂载进虚拟 FS。
 *
 * 返回挂载点；bundle 未暴露 FS/NODEFS 或挂载失败时返回 null（降级行内装载）。
 * 每个 wasm Module 拥有独立虚拟 FS，挂载点固定为 PROJECT_MOUNT_POINT 不冲突。
 */
function mountProjectRoot(swipl: SWIPLModule, basePath: string): string | null {
    const mod = swipl as unknown as { FS?: WasmFS; NODEFS?: unknown };
    if (!mod.FS || !mod.NODEFS) {
        console.warn(
            '[SwiplWorker] 当前 swipl-wasm 构建未暴露 FS/NODEFS，' +
            '退回行内装载（文件内相对加载不可用）。',
        );
        return null;
    }

    try {
        try {
            mod.FS.mkdir(PROJECT_MOUNT_POINT);
        } catch {
            // 已存在则忽略。
        }
        mod.FS.mount(mod.NODEFS, { root: basePath }, PROJECT_MOUNT_POINT);
        return PROJECT_MOUNT_POINT;
    } catch (err) {
        console.warn(
            `[SwiplWorker] NODEFS 挂载失败（${errorMessage(err)}），` +
            '退回行内装载（文件内相对加载不可用）。',
        );
        return null;
    }
}

/**
 * 探测本环境下 prolog.query(text) 接受哪种 goal 写法，并顺便做一次引擎自检。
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
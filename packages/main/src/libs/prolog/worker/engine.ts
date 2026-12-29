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

export type SWIPLModule = Awaited<ReturnType<typeof SWIPL>>;

interface WasmFS {
    mkdir(path: string): void;
    mount(fs: unknown, opts: { readonly root: string }, mountPoint: string): void;
    analyzePath(path: string): { readonly exists: boolean };
    writeFile(path: string, data: string | Uint8Array): void;
    readFile(path: string, opts?: { encoding?: 'utf8' | 'binary' }): string | Uint8Array;
    unlink(path: string): void;
    readdir(path: string): string[];
}

/** NODEFS 项目根挂载点（虚拟 FS 内的固定路径，仅服务查询期访问真实文件）。 */
export const PROJECT_MOUNT_POINT = '/prj';

/** 知识装载用的虚拟会话目录（主文件与静态引用文件都写到这里）。 */
export const INLINE_MOUNT_POINT = '/inline';

export interface EngineLoadSpec {
    readonly realPath: string;
    readonly inlineSource: string | null;
    readonly includeFiles: readonly { readonly relPath: string; readonly content: string }[];
}

const VIRTUAL_SOURCE_NAME = '__swipl_session_source';

export class SwiplEngine {
    readonly swipl: SWIPLModule;
    readonly dialect: GoalDialect;

    engineBaseline: Set<string>;
    readonly ownedPredicates: Set<string>;

    private constructor(
        swipl: SWIPLModule,
        dialect: GoalDialect,
    ) {
        this.swipl = swipl;
        this.dialect = dialect;
        this.engineBaseline = new Set();
        this.ownedPredicates = new Set();
    }

    static async create(basePath: string | null): Promise<SwiplEngine> {
        const swipl = await SWIPL({ arguments: ['-q'] });

        // 可选：把项目根以 NODEFS 挂载进 wasm 虚拟 FS（挂载点 /prj），供
        // 查询期访问真实文件（如临时 consult('/prj/...')）。
        // ⚠️ 与知识装载解耦：知识一律走虚拟会话目录（见 loadKnowledge），
        // 挂载与否只影响 /prj 是否可用，不影响主文件/引用文件能否装载。
        const mountedRoot = basePath ? mountProjectRoot(swipl, basePath) : null;

        const engine = new SwiplEngine(swipl, await detectGoalDialect(swipl));

        engine.engineBaseline = new Set(await engine.listUserPredicates());
        console.log(
            '[SwiplWorker] 引擎就绪，user 基线 ' + engine.engineBaseline.size +
            ' 个谓词' +
            (mountedRoot
                ? `（项目根已挂载：${basePath} → ${mountedRoot}）`
                : `（未挂载项目根；知识装载走虚拟会话目录 ${INLINE_MOUNT_POINT}）`),
        );
        return engine;
    }

    async runGoal(goalBody: string): Promise<Bindings | null> {
        const query = this.swipl.prolog.query(goalText(goalBody, this.dialect));
        const res = await query.once();
        return unwrapBindings(res);
    }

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
     * 按「当前 user 模块的实际谓词清单」修剪 ownedPredicates：不在 present
     * 里的（已被 abolish、已不存在）直接移除。
     *
     * 为什么需要：abolishOwnedPredicates 是 best-effort（逐项 catch、失败
     * 静默），成功后**不清空**集合——失败项要留待下次 rebuild 重试。若不
     * 修剪，该集合只增不减：每次 rebuild 都会为早已消失的谓词再拼一段
     * abolish goal，清理开销与 goal 文本随历史 assert / 装载记录单调增长。
     *
     * present 必须是 **abolish 之后、装载之前** 的 user 谓词清单：此刻仍存
     * 在的才是「没清掉、需要重试」的。
     */
    pruneOwned(present: ReadonlySet<string>): void {
        for (const pred of [...this.ownedPredicates]) {
            if (!present.has(pred)) this.ownedPredicates.delete(pred);
        }
    }

    async abolishOwnedPredicates(): Promise<void> {
        const owned = [...this.ownedPredicates];
        if (owned.length === 0) return;

        console.log('[SwiplWorker] 清理自有谓词 ' + owned.length + ' 项: [' +
            owned.join(', ') + ']');

        try {
            await this.runGoal(buildAbolishOwnedGoal(owned));
        } catch {
            /* best-effort */
        }
    }

    /**
     * 装载知识层：主文件 + 静态引用文件。
     *
     * 两条不变式（与 NODEFS 是否可用无关）：
     *  1. master 已把主文件/被引文件里的静态装载指令中和成无害指令（见
     *     refs.ts 的 stripStaticLoadDirectives），SWI 不会自己顺着这些指令
     *     加载被引文件；
     *  2. 因此被引文件必须由 worker 按「依赖在前」顺序显式 load_files，且
     *     必须装载 master 下发的**已中和**文本——磁盘原始文本仍带装载指令，
     *     直接 load 会重新触发 reconsult（P0-3 同名覆盖 / P0-4 循环装载）。
     *
     * 所以知识一律先写入虚拟会话目录，再从虚拟路径逐份装载；NODEFS 挂载
     * （若可用）与装载解耦。仅当 FS 完全不可用（连 writeFile 都没暴露）时
     * 最后退回流式联合装载（依赖在前顺序，相对加载不可用）。
     */
    async loadKnowledge(spec: EngineLoadSpec): Promise<void> {
        const hasMain = spec.inlineSource !== null &&
            spec.inlineSource.trim().length > 0;

        const fs = this.getFs();
        if (fs && this.tryWriteInlineTree(fs, spec)) {
            // 虚拟会话路径 → 真实磁盘路径 的映射：把 SWI 报错里的
            // `/inline/main.pl` 换回调用方能直接定位的路径（行列号本来是对的，
            // 文件名却是虚拟路径 → 拿不到真实文件）。
            const pathMap = buildVirtualPathMap(spec);

            // ⚠️ 顺序：先 includeFiles（依赖在前），再主文件。
            // 曾在此处漏装 includeFiles（主文件非空时只 load 主文件），
            // 导致「自动预装静默失效」：文件写进了虚拟 FS 却从未进入引擎，
            // 被引用文件的谓词全部 existence_error。
            await this.loadInlineIncludes(spec, pathMap);

            // 主文件为空（源内容为 null 或空白）：视为空知识库，不 load_files
            // （P0-1）——否则 load_files 会对不存在的 /inline/<basename> 抛
            // existence_error。includeFiles 无论是否为 null source 都已写入
            // 虚拟 FS 并装载，保持行为一致、便于诊断。
            if (!hasMain) return;

            const basename = nodePath.basename(spec.realPath);
            const mainVirtual = `${INLINE_MOUNT_POINT}/${basename}`;
            await this.runLoadGoal(
                buildLoadFromPathGoal(mainVirtual),
                pathMap,
                `load_files 未成功（文件: ${spec.realPath}）`,
            );
            return;
        }

        if (!hasMain) return;
        // 流式兜底（FS 完全不可用）。
        const inline = spec.inlineSource as string;
        for (const inc of spec.includeFiles) {
            if (!inc.content || inc.content.trim().length === 0) continue;
            await this.runChecked(
                buildLoadFromStreamGoal(inc.content, inc.relPath),
                `load_files 未成功（include: ${inc.relPath}）`,
            );
        }
        await this.runChecked(
            buildLoadFromStreamGoal(inline, VIRTUAL_SOURCE_NAME),
            'load_files 未成功（clause 源无法被 SWI-Prolog 接受或执行异常）',
        );
    }

    /**
     * 按 spec 给出的顺序（依赖在前）装载静态引用文件。
     *
     * 每个文件都已由 tryWriteInlineTree 写入 ${INLINE_MOUNT_POINT}/<relPath>；
     * 用虚拟绝对路径 load_files，使文件内部（未被中和的）相对加载仍按 SWI
     * 标准相对该文件所在目录解析。
     */
    private async loadInlineIncludes(
        spec: EngineLoadSpec,
        pathMap: ReadonlyMap<string, string>,
    ): Promise<void> {
        const mainDir = nodePath.dirname(spec.realPath);
        for (const inc of spec.includeFiles) {
            if (!inc.content || inc.content.trim().length === 0) continue;
            const safe = sanitizeRelPath(inc.relPath);
            if (safe === null) {
                console.warn(
                    `[SwiplWorker] 跳过非法引用路径（${inc.relPath}）：` +
                    '不在虚拟会话目录内。',
                );
                continue;
            }
            const abs = `${INLINE_MOUNT_POINT}/${safe}`;
            await this.runLoadGoal(
                buildLoadFromPathGoal(abs),
                pathMap,
                `load_files 未成功（引用文件: ${nodePath.resolve(mainDir, safe)}）`,
            );
        }
    }

    /**
     * 执行装载 goal，并把 SWI 报错里的虚拟会话路径洗成真实磁盘路径。
     * 只在报错路径做一次字符串替换，成功路径零额外开销。
     */
    private async runLoadGoal(
        goalBody: string,
        pathMap: ReadonlyMap<string, string>,
        failLabel: string,
    ): Promise<void> {
        try {
            await this.runChecked(goalBody, failLabel);
        } catch (err) {
            throw new Error(localizeVirtualPaths(errorMessage(err), pathMap), {
                cause: err
            });
        }
    }

    private tryWriteInlineTree(fs: WasmFS, spec: EngineLoadSpec): boolean {
        if (typeof fs.writeFile !== 'function' || typeof fs.mkdir !== 'function') {
            return false;
        }

        this.mkdirRecursive(fs, INLINE_MOUNT_POINT);

        for (const inc of spec.includeFiles) {
            const safe = sanitizeRelPath(inc.relPath);
            if (safe === null) continue;
            const abs = `${INLINE_MOUNT_POINT}/${safe}`;
            const dir = nodePath.posix.dirname(abs);
            if (dir && dir !== INLINE_MOUNT_POINT) this.mkdirRecursive(fs, dir);
            fs.writeFile(abs, inc.content);
        }

        if (spec.inlineSource !== null && spec.inlineSource.trim().length > 0) {
            const basename = nodePath.basename(spec.realPath);
            const abs = `${INLINE_MOUNT_POINT}/${basename}`;
            fs.writeFile(abs, spec.inlineSource);
        }

        return true;
    }

    private mkdirRecursive(fs: WasmFS, absDir: string): void {
        if (!absDir || absDir === '/' || absDir === INLINE_MOUNT_POINT) {
            try { fs.mkdir(INLINE_MOUNT_POINT); } catch { /* exists */ }
            return;
        }
        const parent = nodePath.posix.dirname(absDir);
        if (parent && parent !== absDir) this.mkdirRecursive(fs, parent);
        try { fs.mkdir(absDir); } catch { /* exists */ }
    }

    private getFs(): WasmFS | null {
        const fs = (this.swipl as unknown as { FS?: WasmFS }).FS;
        return fs && typeof fs === 'object' ? fs : null;
    }
}

/**
 * 虚拟会话路径（`/inline/...`）→ 真实磁盘路径 的映射。
 *
 * includeFiles 的 relPath 是「相对主文件所在目录的 posix 路径」，与
 * tryWriteInlineTree 写虚拟 FS 时用的键完全同源，这里按同一套换算还原真实
 * 路径。
 */
function buildVirtualPathMap(
    spec: EngineLoadSpec,
): ReadonlyMap<string, string> {
    const mainDir = nodePath.dirname(spec.realPath);
    const map = new Map<string, string>();
    map.set(
        `${INLINE_MOUNT_POINT}/${nodePath.basename(spec.realPath)}`,
        spec.realPath,
    );
    for (const inc of spec.includeFiles) {
        const safe = sanitizeRelPath(inc.relPath);
        if (safe === null) continue;
        map.set(
            `${INLINE_MOUNT_POINT}/${safe}`,
            nodePath.resolve(mainDir, safe),
        );
    }
    return map;
}

/**
 * 把报错文本里的虚拟会话路径替换为真实路径。
 * 长键优先，避免 `/inline/lib/main.pl` 被更短的键截断（如 `/inline/main.pl`）。
 */
function localizeVirtualPaths(
    message: string,
    pathMap: ReadonlyMap<string, string>,
): string {
    let out = message;
    const keys = [...pathMap.keys()].sort((a, b) => b.length - a.length);
    for (const key of keys) {
        if (out.includes(key)) {
            out = out.split(key).join(pathMap.get(key) as string);
        }
    }
    return out;
}

function sanitizeRelPath(rel: string): string | null {
    if (!rel) return null;
    const normalized = rel.replace(/\\/g, '/').replace(/\/+/g, '/');
    if (normalized.startsWith('/')) return null;
    const segs = normalized.split('/');
    if (segs.some((s) => s === '..' || s === '.' || s === '')) return null;
    return normalized;
}

function mountProjectRoot(swipl: SWIPLModule, basePath: string): string | null {
    const mod = swipl as unknown as { FS?: WasmFS; NODEFS?: unknown };
    if (!mod.FS || !mod.NODEFS) {
        console.warn(
            '[SwiplWorker] 当前 swipl-wasm 构建未暴露 FS/NODEFS，不挂载项目根' +
            '（查询期无法按 /prj 访问真实文件；知识装载不受影响）。',
        );
        return null;
    }

    try {
        try { mod.FS.mkdir(PROJECT_MOUNT_POINT); } catch { /* exists */ }
        mod.FS.mount(mod.NODEFS, { root: basePath }, PROJECT_MOUNT_POINT);
        return PROJECT_MOUNT_POINT;
    } catch (err) {
        console.warn(
            `[SwiplWorker] NODEFS 挂载失败（${errorMessage(err)}），不挂载项目根` +
            '（查询期无法按 /prj 访问真实文件；知识装载不受影响）。',
        );
        return null;
    }
}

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
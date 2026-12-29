// packages/main/src/libs/prolog/worker/engine.ts
import { promises as nodeFs } from 'node:fs';
import nodePath from 'node:path';
import SWIPL from 'swipl-wasm/dist/swipl/swipl-bundle.js';
import { extractClauseIndicatorInfo } from '../refs.js';
import { errorMessage } from './errors.js';
import {
    buildAbolishOwnedGoal,
    buildDeclareMultifileGoal,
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
    analyzePath(path: string): { readonly exists: boolean };
    writeFile(path: string, data: string | Uint8Array): void;
    readFile(path: string, opts?: { encoding?: 'utf8' | 'binary' }): string | Uint8Array;
    unlink(path: string): void;
    rmdir?(path: string): void;
    readdir(path: string): string[];
}

/**
 * 只读快照根（虚拟 FS 内的固定路径）。
 *
 * 引擎把**主文件所在目录**（知识目录）物化成这个内存目录，供查询期以
 * `/prj/...` 读普通文件（如 `consult('/prj/other.pl')`）。
 * 为什么是「内存快照」而不是 NODEFS 挂载，见 refreshReadOnlySnapshot。
 */
export const SNAPSHOT_MOUNT_POINT = '/prj';

/** 知识装载用的虚拟会话目录（主文件与静态引用文件都写到这里）。 */
export const INLINE_MOUNT_POINT = '/inline';

export interface EngineLoadSpec {
    readonly realPath: string;
    readonly inlineSource: string | null;
    readonly includeFiles: readonly { readonly relPath: string; readonly content: string }[];
}

const VIRTUAL_SOURCE_NAME = '__swipl_session_source';

/** /prj 只读快照的容量上限（超限即停止拷贝并告警；不影响知识装载）。 */
const SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_MAX_FILES = 2000;
const SNAPSHOT_MAX_DEPTH = 12;
/** 快照跳过的大目录（`.` 开头目录另由 name.startsWith('.') 统一跳过）。 */
const SNAPSHOT_SKIP_DIRS = new Set(['node_modules']);

export class SwiplEngine {
    readonly swipl: SWIPLModule;
    readonly dialect: GoalDialect;

    engineBaseline: Set<string>;
    readonly ownedPredicates: Set<string>;

    /** 上一轮写进 /prj 的快照内容，按此删除（避免依赖 readdir 的可用性）。 */
    private snapshotFiles: string[] = [];
    private snapshotDirs: string[] = [];

    private constructor(
        swipl: SWIPLModule,
        dialect: GoalDialect,
    ) {
        this.swipl = swipl;
        this.dialect = dialect;
        this.engineBaseline = new Set();
        this.ownedPredicates = new Set();
    }

    static async create(): Promise<SwiplEngine> {
        const swipl = await SWIPL({ arguments: ['-q'] });

        const engine = new SwiplEngine(swipl, await detectGoalDialect(swipl));

        engine.engineBaseline = new Set(await engine.listUserPredicates());
        console.log(
            '[SwiplWorker] 引擎就绪，user 基线 ' + engine.engineBaseline.size +
            ' 个谓词' +
            `（知识装载走虚拟目录 ${INLINE_MOUNT_POINT}；` +
            `只读快照 ${SNAPSHOT_MOUNT_POINT} 于装载时物化）`,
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
     * 提前执行所有被装载文件（主文件与静态引用文件）中的 `:- multifile`
     * 声明。
     *
     * 必须在任何 load_files 之前执行。原因：跨文件定义的谓词只有在任何定义
     * 文件装载之前已声明为 multifile，后续文件的子句才会合并；否则 SWI 对
     * 第二次定义执行跨文件重定义（整体覆盖），先装载文件的子句静默丢失，
     * 之后再声明 multifile 已无法恢复。
     *
     * 不仅主文件，includeFiles 中的显式 `:- multifile` 也必须提前执行：
     * 同一个谓词可能定义于多个被引用文件，声明却写在其中较晚装载的文件里。
     */
    private async declareMultifilePredicates(
        spec: EngineLoadSpec,
    ): Promise<void> {
        const indicators = new Set<string>();
        const scan = (source: string | null): void => {
            if (!source) return;
            for (const pi of extractClauseIndicatorInfo(source).multifile) {
                indicators.add(pi);
            }
        };

        scan(spec.inlineSource);
        for (const includeFile of spec.includeFiles) {
            scan(includeFile.content);
        }

        if (indicators.size === 0) return;

        await this.runChecked(
            buildDeclareMultifileGoal([...indicators]),
            'multifile 谓词声明失败',
        );
    }

    /**
     * 装载知识层：主文件 + 静态引用文件。
     *
     * 两条不变式：
     *  1. master 已把主文件/被引文件里的静态装载指令中和成无害指令（见
     *     refs.ts 的 stripStaticLoadDirectives），SWI 不会自己顺着这些指令
     *     加载被引文件；
     *  2. 因此被引文件必须由 worker 按「依赖在前」顺序显式 load_files，且
     *     必须装载 master 下发的**已中和**文本——磁盘原始文本仍带装载指令，
     *     直接 load 会重新触发 reconsult（P0-3 同名覆盖 / P0-4 循环装载）。
     *
     * 所以知识一律先写入虚拟会话目录，再从虚拟路径逐份装载；/prj 只读快照
     * 是独立的便捷读视图（见 refreshReadOnlySnapshot），不参与装载。仅当
     * FS 完全不可用（连 writeFile 都没暴露）时最后退回流式联合装载（依赖
     * 在前顺序，相对加载不可用）。
     */
    async loadKnowledge(spec: EngineLoadSpec): Promise<void> {
        // 必须在任何 load_files 之前执行，否则跨文件重定义已发生，声明太晚。
        await this.declareMultifilePredicates(spec);

        const hasMain = spec.inlineSource !== null &&
            spec.inlineSource.trim().length > 0;

        const fs = this.getFs();
        if (fs && this.tryWriteInlineTree(fs, spec)) {
            // 虚拟会话路径 → 真实磁盘路径 的映射：把 SWI 报错里的
            // `/inline/main.pl` 换回调用方能直接定位的路径（行列号本来是对的，
            // 文件名却是虚拟路径 → 拿不到真实文件）。
            const pathMap = buildVirtualPathMap(spec);

            // 只读快照先物化：装载过程中的任何 consult('/prj/...') 都应看到
            // 与本轮同步一致的目录内容。
            await this.refreshReadOnlySnapshot(fs, nodePath.dirname(spec.realPath));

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

    /**
     * 把知识目录（主文件所在目录）物化成 /prj 下的**只读内存快照**。
     *
     * 为什么不用 NODEFS 直接挂宿主目录：NODEFS 是**可读写**的 —— wasm 里
     * 一段 LLM 生成的 goal（`open('/prj/x.pl', write, S)`、`delete_file/1`、
     * `rename_file/2` ……）能直接改/删宿主真实文件，完全绕过主进程的编辑
     * 工具（路径白名单、审计、备份）。而 /prj 的定位只是「查询期能读到
     * 文件」，不需要写：LLM 改文件走编辑工具，知识变化由 master 的内容变化
     * 检测 → rebuild 带进来（重建时本函数会刷新快照）。
     *
     * 物化到 MEMFS 是**结构性只读**：写操作只落在 wasm 内存里，宿主磁盘
     * 永远不可能被触碰（写进去的内容在下次刷新/实例销毁时丢弃）。代价是
     * 快照不是实时视图——刷新时机就是 loadKnowledge（首次装载 + 每次重建）。
     *
     * 范围与上限：只快照知识目录树内的普通文件，跳过 `.` 开头目录、
     * node_modules 与符号链接（防逃逸/环）；总量/文件数/深度超限即停止拷贝
     * 并告警。知识本体走 /inline，**不依赖**本快照，所以截断只影响
     * 「查询期顺手读文件」这个便捷能力。
     */
    private async refreshReadOnlySnapshot(
        fs: WasmFS,
        knowledgeDir: string,
    ): Promise<void> {
        if (typeof fs.writeFile !== 'function' || typeof fs.mkdir !== 'function') {
            return; // FS 不完整：/prj 也不可用（loadKnowledge 会走流式兜底）
        }

        // 清掉上一轮快照：文件先删、目录后删（逆序，保证子目录先于父目录）。
        if (typeof fs.unlink === 'function') {
            for (const file of this.snapshotFiles) {
                try { fs.unlink(file); } catch { /* ignore */ }
            }
        }
        if (typeof fs.rmdir === 'function') {
            for (const dir of [...this.snapshotDirs].reverse()) {
                try { fs.rmdir(dir); } catch { /* ignore */ }
            }
        }
        this.snapshotFiles = [];
        this.snapshotDirs = [];

        try { fs.mkdir(SNAPSHOT_MOUNT_POINT); } catch { /* exists */ }

        let totalBytes = 0;
        let fileCount = 0;
        let truncated = false;

        const walk = async (
            absDir: string,
            relDir: string,
            depth: number,
        ): Promise<void> => {
            if (truncated) return;
            if (depth > SNAPSHOT_MAX_DEPTH) {
                truncated = true;
                return;
            }

            const entries = await readDirEntries(absDir);

            for (const entry of entries) {
                if (truncated) break;
                const name = entry.name;
                if (name.startsWith('.') || SNAPSHOT_SKIP_DIRS.has(name)) continue;
                if (entry.isSymbolicLink()) continue;

                const abs = nodePath.join(absDir, name);
                const rel = relDir ? `${relDir}/${name}` : name;
                const virt = `${SNAPSHOT_MOUNT_POINT}/${rel}`;

                if (entry.isDirectory()) {
                    try {
                        fs.mkdir(virt);
                        this.snapshotDirs.push(virt);
                    } catch { /* exists */ }
                    await walk(abs, rel, depth + 1);
                    continue;
                }
                if (!entry.isFile()) continue;

                if (fileCount >= SNAPSHOT_MAX_FILES) {
                    truncated = true;
                    break;
                }

                // 先 stat 再读：若直接用 readFile，超大文件会先被整份读进
                // 内存（4GB 文件足以把主进程堆打爆），再在内存里被拒绝。
                // stat 提前止损；读后再兜一次底（stat 到 readFile 之间文件
                // 可能变大）。
                let buf: Buffer;
                try {
                    const st = await nodeFs.stat(abs);
                    if (totalBytes + st.size > SNAPSHOT_MAX_BYTES) {
                        truncated = true;
                        break;
                    }
                    buf = await nodeFs.readFile(abs);
                } catch {
                    continue;
                }
                if (totalBytes + buf.byteLength > SNAPSHOT_MAX_BYTES) {
                    truncated = true;
                    break;
                }
                totalBytes += buf.byteLength;
                fileCount += 1;
                try {
                    fs.writeFile(virt, buf);
                    this.snapshotFiles.push(virt);
                } catch { /* ignore */ }
            }
        };

        await walk(knowledgeDir, '', 0);

        if (truncated) {
            console.warn(
                `[SwiplWorker] ${SNAPSHOT_MOUNT_POINT} 只读快照被截断` +
                `（上限 ${SNAPSHOT_MAX_FILES} 文件 / ${SNAPSHOT_MAX_BYTES} 字节 / ` +
                `深度 ${SNAPSHOT_MAX_DEPTH}）：已拷贝 ${fileCount} 个文件。` +
                `知识本体走 ${INLINE_MOUNT_POINT}，不受影响。`,
            );
        }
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
 * 读目录项（withFileTypes）；失败（权限/不存在/竞态）返回空数组。
 *
 * ⚠️ 不要写成 `let entries: Awaited<ReturnType<typeof nodeFs.readdir>>`：
 * readdir 有多个重载，`ReturnType` 会挑到末尾那一支（`Dirent<NonSharedBuffer>[]`），
 * 而 `{ withFileTypes: true }` 实际返回 `Dirent<string>[]` —— 注解与实际类型
 * 对不上（ts(2322)），随后 `entry.name` 退化成 `NonSharedBuffer`，`startsWith` /
 * 路径拼接连环报错。这里不写注解，让类型从调用点自行推断（也不依赖 `Dirent`
 * 的泛型参数，跨 @types/node 版本都稳）。
 */
async function readDirEntries(absDir: string) {
    try {
        return await nodeFs.readdir(absDir, { withFileTypes: true });
    } catch {
        return [];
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
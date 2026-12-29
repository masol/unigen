// packages/main/src/libs/prolog/instance.ts
import type { ISessionServices } from '$types/blueprint/services.js';
import Logger from 'electron-log/main.js';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { SwiplInstance } from './api.js';
import {
    makePrologFileKey,
    PROLOG_INCLUDE_MAX_TOTAL_BYTES,
} from './paths.js';
import {
    extractStaticLoadRefs,
    findUnsupportedLoadDirectives,
    MAX_REF_DEPTH,
    resolveStaticRef,
    stripStaticLoadDirectives,
} from './refs.js';
import type {
    PrologQueryOptions,
    PrologQueryResult,
} from './types.js';
import type { SwiplWorkerTransport } from './worker-client.js';
import type {
    SwiplIncludeFile,
    SwiplLoadSpec,
    SwiplWorkerQueryOptions,
} from './worker/protocol.js';

/**
 * 管理器内部使用的实例协作面。
 * 对业务方仍然只暴露 `SwiplInstance`；生命周期相关方法只给管理器使用。
 */
export interface ManagedSwiplInstance extends SwiplInstance {
    ensureReady(forceReload?: boolean): Promise<void>;
    isReusable(): boolean;
    tryRevive(): boolean;
    registerToSession(services: ISessionServices | null): void;
    destroyNow(): Promise<void>;
}

export interface SwiplInstanceImplConfig {
    readonly filePath: string;
    readonly basePath: string | null;
    readonly workerKey: string;
    readonly workerClient: SwiplWorkerTransport;
    readonly closeGraceMs: number;
    readonly onDestroyed: (instance: ManagedSwiplInstance) => void;
}

export function createSwiplInstance(
    config: SwiplInstanceImplConfig,
): ManagedSwiplInstance {
    return new SwiplInstanceImpl(config);
}

interface FileStatSnapshot {
    readonly mtimeMs: number;
    readonly size: number;
}

type IncludeSnapshot = Map<string, FileStatSnapshot>;

interface IncludeCollectResult {
    files: SwiplIncludeFile[];
    snapshot: IncludeSnapshot;
    discovered: string[];
    /**
     * 引用了、但 stat 失败的候选（主文件目录树内、但磁盘不存在）。
     * 见 `syncFromFile` —— 非空即视为装载失败（P0-2）。
     */
    missingRefs: string[];
    /**
     * 同 basename 但 relPath 不同的引用。SWI 匿名 source_file 下 reconsult
     * 会互相覆盖，预装后也仍会触发重新加载 → 直接报错（P0-3）。
     */
    basenameCollisions: string[];
    /**
     * 无法自动预装的装载指令（include / 变量或计算项 consult / 越界或绝对
     * 路径引用 / 列表式指令里的同类条目等）。
     * 非空即视为装载失败：静默忽略会让用户看到"加载成功但谓词缺失"
     * （swipl-wasm 下 directive 运行期错误会被 load_files 吞掉）。
     */
    unsupportedDirectives: string[];
}

class SwiplInstanceImpl implements ManagedSwiplInstance {
    readonly filePath: string;
    readonly type: string;

    private readonly basePath: string | null;
    private readonly workerKey: string;
    private readonly workerClient: SwiplWorkerTransport;
    private readonly closeGraceMs: number;
    private readonly onDestroyed: (instance: ManagedSwiplInstance) => void;

    private initialized = false;
    /**
     * 上一次**真正下发给 worker** 的主文件内容（原始文本，未经剥离）。
     * 与 `loadedContent` 同源，用于「内容未变就不 rebuild」——避免误清空
     * 动态层（P0-6）。字符串整体比较，比 mtime+size 更稳。
     */
    private loadedContent: string | null = null;
    private loadedStat: FileStatSnapshot | null = null;
    private lastIncludeSnapshot: IncludeSnapshot | null = null;
    private syncChain: Promise<void> = Promise.resolve();

    private closeTimer: ReturnType<typeof setTimeout> | null = null;
    private destroyPromise: Promise<void> | null = null;
    private destroyed = false;
    private sessionRegistrations = 0;

    constructor(config: SwiplInstanceImplConfig) {
        this.filePath = config.filePath;
        this.type = makeSwiplServiceType(config.filePath);
        this.basePath = config.basePath;
        this.workerKey = config.workerKey;
        this.workerClient = config.workerClient;
        this.closeGraceMs = config.closeGraceMs;
        this.onDestroyed = config.onDestroyed;
    }

    ensureReady(forceReload = false): Promise<void> {
        if (!this.isReusable()) {
            return Promise.reject(
                new Error('[SwiplInstance] 实例正在销毁或已销毁'),
            );
        }
        return this.enqueueSync(() => this.#syncFromFile(forceReload));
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
        if (services.get(this.type) === this) return;
        if (services.register(this)) {
            this.sessionRegistrations += 1;
        }
    }

    destroyNow(): Promise<void> {
        if (this.destroyPromise) return this.destroyPromise;
        this.clearCloseTimer();
        this.destroyPromise = this.syncChain.then(async () => {
            try {
                await this.workerClient.releaseInstance(this.workerKey);
            } catch {
                /* best-effort */
            } finally {
                this.initialized = false;
                this.loadedContent = null;
                this.loadedStat = null;
                this.lastIncludeSnapshot = null;
                this.sessionRegistrations = 0;
                this.destroyed = true;
                this.onDestroyed(this);
            }
        });
        return this.destroyPromise;
    }

    async close(): Promise<void> {
        if (this.sessionRegistrations > 0) {
            this.sessionRegistrations -= 1;
        }
        if (this.sessionRegistrations === 0) {
            this.scheduleDestroy();
        }
    }

    async query(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologQueryResult> {
        this.assertReusable();
        return this.enqueueSync(async () => {
            await this.#syncFromFile(options?.forceReload === true);
            return this.workerClient.query(
                this.workerKey,
                query,
                toWorkerQueryOptions(options),
            );
        });
    }

    async assertClauses(clauses: readonly string[]): Promise<number> {
        this.assertReusable();
        return this.enqueueSync(async () => {
            await this.#syncFromFile();
            return this.workerClient.assertClauses(this.workerKey, clauses);
        });
    }

    async retractClauses(targets: readonly string[]): Promise<number> {
        this.assertReusable();
        return this.enqueueSync(async () => {
            await this.#syncFromFile();
            return this.workerClient.retractClauses(this.workerKey, targets);
        });
    }

    private assertReusable(): void {
        if (!this.isReusable()) {
            throw new Error('[SwiplInstance] 实例正在销毁或已销毁');
        }
    }

    private enqueueSync<R>(fn: () => Promise<R>): Promise<R> {
        const task = this.syncChain.then(fn);
        this.syncChain = task.then(
            () => undefined,
            () => undefined,
        );
        return task;
    }

    async #statDiscoveredFiles(): Promise<IncludeSnapshot> {
        const snapshot: IncludeSnapshot = new Map();
        // 从 lastIncludeSnapshot 拿 key（绝对），再重 stat。
        if (this.lastIncludeSnapshot) {
            for (const key of this.lastIncludeSnapshot.keys()) {
                try {
                    const st = await fs.stat(key);
                    snapshot.set(key, {
                        mtimeMs: st.mtimeMs,
                        size: st.size,
                    });
                } catch {
                    /* missing —— 视为变化，进入完整 sync 触发正确处理 */
                }
            }
        }
        return snapshot;
    }

    private includeSnapshotEquals(next: IncludeSnapshot): boolean {
        return snapshotsEqual(this.lastIncludeSnapshot, next);
    }

    async #collectIncludeFiles(content: string): Promise<IncludeCollectResult> {
        const mainDir = nodePath.dirname(this.filePath);
        const visited = new Set<string>([makePrologFileKey(this.filePath)]);
        const snapshot: IncludeSnapshot = new Map();
        const files: SwiplIncludeFile[] = [];
        const discovered: string[] = [];
        const missingRefs: string[] = [];
        const basenameCollisions: string[] = [];
        const unsupportedDirectives: string[] = [];
        const byBasename = new Map<string, string[]>();
        let totalBytes = 0;

        const mainRel = toPosixRelPath(mainDir, this.filePath);
        for (const p of findUnsupportedLoadDirectives(content)) {
            unsupportedDirectives.push(`${mainRel}: ${p}`);
        }

        const visit = async (absPath: string, depth: number): Promise<void> => {
            const key = makePrologFileKey(absPath);
            if (visited.has(key)) return;
            visited.add(key);
            discovered.push(absPath);

            if (depth > MAX_REF_DEPTH) {
                throw new Error(
                    `[Prolog] 静态引用嵌套深度超过上限（${MAX_REF_DEPTH}）：` +
                    `${absPath}。请检查引用链是否失控。`,
                );
            }

            let stat: FileStatSnapshot;
            try {
                const st = await fs.stat(absPath);
                stat = { mtimeMs: st.mtimeMs, size: st.size };
            } catch {
                missingRefs.push(absPath);
                return;
            }
            snapshot.set(key, stat);

            let fileContent: string;
            try {
                fileContent = await fs.readFile(absPath, 'utf8');
            } catch {
                snapshot.delete(key);
                missingRefs.push(absPath);
                return;
            }

            totalBytes += Buffer.byteLength(fileContent, 'utf8');
            if (totalBytes > PROLOG_INCLUDE_MAX_TOTAL_BYTES) {
                throw new Error(
                    `[Prolog] 主文件静态引用的文件总量超过上限 ` +
                    `(${PROLOG_INCLUDE_MAX_TOTAL_BYTES} 字节)：已读 ${totalBytes} 字节。` +
                    `请减少引用或合并知识文件。`,
                );
            }

            const relPath = toPosixRelPath(mainDir, absPath);
            for (const p of findUnsupportedLoadDirectives(fileContent)) {
                unsupportedDirectives.push(`${relPath}: ${p}`);
            }

            const base = relPath;
            const list = byBasename.get(nodePath.posix.basename(base)) ?? [];
            list.push(relPath);
            byBasename.set(nodePath.posix.basename(base), list);

            // 递归**先**访问依赖，再入列——保证 files 数组「依赖在前」。
            for (const ref of extractStaticLoadRefs(fileContent)) {
                const resolved = resolveStaticRef(
                    ref,
                    nodePath.dirname(absPath),
                    mainDir,
                );
                if (resolved !== null) await visit(resolved, depth + 1);
            }

            files.push({ relPath, content: fileContent });
        };

        for (const ref of extractStaticLoadRefs(content)) {
            const resolved = resolveStaticRef(ref, mainDir, mainDir);
            if (resolved !== null) await visit(resolved, 1);
        }

        for (const [base, paths] of byBasename) {
            if (paths.length > 1) {
                basenameCollisions.push(
                    `${base} → ${paths.join(' , ')}`,
                );
            }
        }

        return {
            files,
            snapshot,
            discovered,
            missingRefs,
            basenameCollisions,
            unsupportedDirectives,
        };
    }

    async #readFileStat(): Promise<{
        content: string;
        stat: FileStatSnapshot | null;
    }> {
        try {
            const st = await fs.stat(this.filePath);
            try {
                const content = await fs.readFile(this.filePath, 'utf8');
                return {
                    content,
                    stat: { mtimeMs: st.mtimeMs, size: st.size },
                };
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                    return { content: '', stat: null };
                }
                throw err;
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                return { content: '', stat: null };
            }
            throw err;
        }
    }

    async #syncFromFile(forceReload = false): Promise<void> {
        if (!forceReload && this.initialized) {
            // 快路径：主文件 content 整体比较（比 mtime+size 稳）。stat 只在
            // content 读失败 / 不存在时缩短路径；正常路径都读一次看看是否
            // 与 loadedContent 相等。.pl 文件通常很小。
            let currentContent: string | null;
            try {
                currentContent = await fs.readFile(this.filePath, 'utf8');
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                    currentContent = '';
                } else {
                    throw err;
                }
            }
            if (currentContent === this.loadedContent) {
                // 主文件未变：再看 includeFiles。
                const snapshot = await this.#statDiscoveredFiles();
                if (this.includeSnapshotEquals(snapshot)) return;
            }
        }

        let content: string;
        let stat: FileStatSnapshot | null;
        try {
            ({ content, stat } = await this.#readFileStat());
        } catch (err) {
            this.loadedStat = null;
            throw err;
        }
        this.loadedStat = stat;
        const hasContent = content.trim().length > 0;

        const prevInclude = this.lastIncludeSnapshot;
        let collected: IncludeCollectResult;
        try {
            collected = await this.#collectIncludeFiles(content);
        } catch (err) {
            this.lastIncludeSnapshot = null;
            throw err;
        }

        // P0-2：引用目标缺失 → 显式报错（与工具文档一致）。
        if (collected.missingRefs.length > 0) {
            this.lastIncludeSnapshot = null;
            throw new Error(
                `[Prolog] 主文件 ${this.filePath} 的静态引用目标缺失：` +
                collected.missingRefs
                    .map((p) => toPosixRelPath(nodePath.dirname(this.filePath), p))
                    .join(' , ') +
                '。请创建文件或删除对应 consult/ensure_loaded/use_module 指令。',
            );
        }

        // P0-3：同 basename 不同 relPath → 显式报错。
        if (collected.basenameCollisions.length > 0) {
            this.lastIncludeSnapshot = null;
            throw new Error(
                `[Prolog] 主文件 ${this.filePath} 的静态引用存在同名文件冲突：` +
                collected.basenameCollisions.join('；') +
                '。请为重名文件之一改名（或删除其一），避免预装时相互覆盖。',
            );
        }

        // 不支持自动预装的装载指令（include / 变量或计算项 consult / 越界或
        // 绝对路径引用等）→ 显式报错。swipl-wasm 会静默吞掉 directive 运行期
        // 错误，不报错就会出现"加载成功但谓词缺失"的隐蔽失败。
        if (collected.unsupportedDirectives.length > 0) {
            this.lastIncludeSnapshot = null;
            throw new Error(
                `[Prolog] 主文件 ${this.filePath} 含无法自动预装的装载指令（会静默失效）：` +
                collected.unsupportedDirectives.join('；') +
                "。请改写为静态字面量 consult('x.pl')，且引用路径须位于主文件目录树内" +
                '（不允许绝对路径或 .. 越界）；include/1 不支持，请直接内联文件内容或改用 consult。',
            );
        }

        this.lastIncludeSnapshot = collected.snapshot;

        // P0-3/P0-4 根治：剥离静态装载指令。
        const installedRefs = new Set(collected.files.map((f) => f.relPath));
        const mainDir = nodePath.dirname(this.filePath);
        const strippedMain = stripStaticLoadDirectives(
            content,
            installedRefs,
            mainDir,
            mainDir,
        );
        const strippedIncludes: SwiplIncludeFile[] = collected.files.map((f) => {
            const fAbs = nodePath.resolve(mainDir, f.relPath);
            return {
                relPath: f.relPath,
                content: stripStaticLoadDirectives(
                    f.content,
                    installedRefs,
                    nodePath.dirname(fAbs),
                    mainDir,
                ),
            };
        });

        if (!this.initialized) {
            await this.workerClient.ensureInstance(
                this.workerKey,
                this.makeLoadSpec(hasContent, strippedMain, strippedIncludes),
            );
            this.initialized = true;
            this.loadedContent = content;

            Logger.debug(
                `[Prolog] 实例 [${this.filePath}] 已初始化` +
                `（静态引用文件 ${strippedIncludes.length} 份）`,
            );
            return;
        }

        const includeChanged = !snapshotsEqual(prevInclude, collected.snapshot);
        if (!forceReload && !includeChanged && this.loadedContent === content) {
            return;
        }

        try {
            await this.workerClient.rebuildInstance(
                this.workerKey,
                this.makeLoadSpec(hasContent, strippedMain, strippedIncludes),
            );
        } catch (err) {
            this.loadedStat = null;
            this.lastIncludeSnapshot = null;
            this.loadedContent = null;
            throw err;
        }
        this.loadedContent = content;

        Logger.debug(
            forceReload
                ? `[Prolog] 实例 [${this.filePath}] 已按请求强制重载（动态子句层已清空，` +
                `静态引用文件 ${strippedIncludes.length} 份）`
                : `[Prolog] 实例 [${this.filePath}] 已按最新文件重载` +
                `（静态引用文件 ${strippedIncludes.length} 份）`,
        );
    }

    private makeLoadSpec(
        hasContent: boolean,
        content: string,
        includeFiles: readonly SwiplIncludeFile[],
    ): SwiplLoadSpec {
        return {
            filePath: this.filePath,
            basePath: this.basePath,
            source: hasContent ? content : null,
            // includeFiles 已是「依赖在前」顺序（#collectIncludeFiles 后序
            // push）；worker 侧按此顺序装载。
            includeFiles,
        };
    }

    private scheduleDestroy(): void {
        if (!this.isReusable()) return;
        if (this.closeTimer) return;
        this.closeTimer = setTimeout(() => {
            this.closeTimer = null;
            void this.destroyNow();
        }, this.closeGraceMs);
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

export function makeSwiplServiceType(filePath: string): string {
    return `swipl:${makePrologFileKey(filePath)}`;
}

function snapshotsEqual(
    a: IncludeSnapshot | null,
    b: IncludeSnapshot | null,
): boolean {
    if (a === b) return true;
    if (!a || !b || a.size !== b.size) return false;
    for (const [key, stat] of a) {
        const other = b.get(key);
        if (
            other === undefined ||
            other.mtimeMs !== stat.mtimeMs ||
            other.size !== stat.size
        ) {
            return false;
        }
    }
    return true;
}

function toPosixRelPath(from: string, to: string): string {
    const rel = nodePath.relative(from, to);
    return nodePath.sep === '\\' ? rel.split(nodePath.sep).join('/') : rel;
}

function toWorkerQueryOptions(
    options?: PrologQueryOptions,
): SwiplWorkerQueryOptions {
    return {
        maxSolutions: options?.maxSolutions,
        once: options?.once,
    };
}
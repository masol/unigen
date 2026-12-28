// packages/main/src/libs/prolog/instance.ts
import type { ISessionServices } from '$types/blueprint/services.js';
import Logger from 'electron-log/main.js';
import { promises as fs } from 'node:fs';
import type { SwiplInstance } from './api.js';
import { makePrologFileKey } from './paths.js';
import type {
    PrologQueryOptions,
    PrologQueryResult,
} from './types.js';
import type { SwiplWorkerTransport } from './worker-client.js';
import type {
    SwiplLoadSpec,
    SwiplWorkerQueryOptions,
} from './worker/protocol.js';

/**
 * 管理器内部使用的实例协作面。
 * 对业务方仍然只暴露 `SwiplInstance`；生命周期相关方法只给管理器使用。
 */
export interface ManagedSwiplInstance extends SwiplInstance {
    /**
     * 同步磁盘文件到 worker。
     * forceReload=true 时无视内容比较，强制重载（会清空动态子句层）。
     */
    ensureReady(forceReload?: boolean): Promise<void>;
    isReusable(): boolean;
    tryRevive(): boolean;
    registerToSession(services: ISessionServices | null): void;
    destroyNow(): Promise<void>;
}

export interface SwiplInstanceImplConfig {
    /** 实例对应的 .pl 文件绝对路径（实例身份）。 */
    readonly filePath: string;
    /** 项目根绝对路径（worker 侧 NODEFS 挂载用）；null 表示不挂载。 */
    readonly basePath: string | null;
    /** worker 侧实例槽位 key（`${文件 key}#${uuid}`）。 */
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

/** 文件变化检测用的 stat 快照。 */
interface FileStatSnapshot {
    readonly mtimeMs: number;
    readonly size: number;
}

/**
 * 单个 Prolog 会话（一个 .pl 文件）的客户端实现。
 *
 * 知识分两层：
 *  - 文件层：`filePath` 是 LLM 维护的 .pl 文件（真相源）。每次操作前检测文件：
 *    先用 stat（mtimeMs+size）做廉价变化检测，未变化直接复用 worker 现状；
 *    变化则读取全文，与上次已加载内容比较，不同才触发 worker 重载。
 *    master 读取的内容仅用于变化检测与无挂载时的行内装载降级；
 *    worker 侧挂载了项目根（NODEFS）时直接从挂载路径读取真实磁盘文件，
 *    文件内的相对加载（consult('utils.pl') 等）因此可用。stat 快照取自
 *    读取之前，读取后发生的变化下次必然被 stat 差异捕获，不会漏检；
 *  - 动态层：assertClauses / retractClauses 直接改 worker 内的 user 模块，
 *    用于不重载文件的增量测试；任何文件重载（内容变化或 forceReload）都会清掉它。
 *
 * 并发：文件同步、动态层操作与查询全部通过 `syncChain` 串行化。
 * 查询 goal 依赖引擎级全局变量（nb_setval/nb_getval/nb_current）做解数
 * 计数与截断标记，同一 wasm 引擎上的查询一旦交错就会互踩状态；串行化
 * 把这一隐式假设变成显式保证。不同文件实例各持独立引擎，仍可并行。
 */
class SwiplInstanceImpl implements ManagedSwiplInstance {
    readonly filePath: string;
    readonly type: string;

    /** 项目根（NODEFS 挂载用）；null 表示不挂载。 */
    private readonly basePath: string | null;
    private readonly workerKey: string;
    private readonly workerClient: SwiplWorkerTransport;
    private readonly closeGraceMs: number;
    private readonly onDestroyed: (instance: ManagedSwiplInstance) => void;

    /** worker 侧是否已 ensureInstance 创建 SWIPL wasm 模块。 */
    private initialized = false;
    /** 上次触发装载时 master 读到的文件文本（变化检测基线）。 */
    private loadedContent: string | null = null;
    /** 上次同步成功时（读取前）捕获的文件 stat 快照；null 表示文件不存在。 */
    private lastSyncStat: FileStatSnapshot | null = null;
    /** 文件同步、动态层操作与查询的串行链。 */
    private syncChain: Promise<void> = Promise.resolve();

    private closeTimer: ReturnType<typeof setTimeout> | null = null;
    private destroyPromise: Promise<void> | null = null;
    private destroyed = false;

    /**
     * 当前实例被注册到多少个不同的会话服务容器中。
     * 每个容器关闭时调用一次 `close()`；只有计数归零后才进入销毁缓冲。
     */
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

    // --------------------------------------------------------------------------
    // ManagedSwiplInstance
    // --------------------------------------------------------------------------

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

        // 容器里已是自己：此前注册过，短路返回。
        // （必须短路，否则同一容器重复 register 会让计数 > 实际注册数，
        //  close() 的扣减永远到不了 0，实例变成永不销毁。）
        if (services.get(this.type) === this) return;

        // 容器里可能是 null（首次注册），也可能残留一个已销毁的旧实例。
        // 两种情况都必须主动重新注册。
        if (services.register(this)) {
            this.sessionRegistrations += 1;
        }
    }

    destroyNow(): Promise<void> {
        if (this.destroyPromise) return this.destroyPromise;

        this.clearCloseTimer();

        // 排到同步链末尾：避免"销毁"与在途文件同步/动态操作/查询打架。
        this.destroyPromise = this.syncChain.then(async () => {
            try {
                await this.workerClient.releaseInstance(this.workerKey);
            } catch {
                // worker 可能已关闭或实例不存在；释放属于 best-effort。
            } finally {
                this.initialized = false;
                this.loadedContent = null;
                this.lastSyncStat = null;
                this.sessionRegistrations = 0;
                this.destroyed = true;
                this.onDestroyed(this);
            }
        });

        return this.destroyPromise;
    }

    // --------------------------------------------------------------------------
    // ISessionService
    // --------------------------------------------------------------------------

    async close(): Promise<void> {
        if (this.sessionRegistrations > 0) {
            this.sessionRegistrations -= 1;
        }
        if (this.sessionRegistrations === 0) {
            this.scheduleDestroy();
        }
    }

    // --------------------------------------------------------------------------
    // SwiplInstance
    // --------------------------------------------------------------------------

    async query(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologQueryResult> {
        this.assertReusable();
        // 查询同样入链：先保证 worker 中的 user 模块与磁盘文件一致
        // （forceReload=true 时强制重载并清空动态子句层），再执行查询，
        // 避免同一 wasm 引擎上的查询交错（见类注释）。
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
        // 与文件同步同链串行：先保证文件层最新，再叠加动态子句。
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

    // --------------------------------------------------------------------------
    // 内部实现
    // --------------------------------------------------------------------------

    private assertReusable(): void {
        if (!this.isReusable()) {
            throw new Error('[SwiplInstance] 实例正在销毁或已销毁');
        }
    }

    private enqueueSync<R>(fn: () => Promise<R>): Promise<R> {
        const task = this.syncChain.then(fn);
        // 不让任何调用方失败后污染链条：链始终向前走。
        this.syncChain = task.then(
            () => undefined,
            () => undefined,
        );
        return task;
    }

    /**
     * stat 廉价检测：mtimeMs+size 与上次同步一致即视为文件未变化。
     * 误判只朝"多读一次"方向发生（快照取自读取之前，见 #readFileStat），
     * 不会漏掉真实变化。
     * 注意：mtime 粒度极粗的文件系统（个别网络挂载为秒级）上，同一粒度内
     * 等长改写理论上可能漏检；本地盘为毫秒级，风险可忽略。
     */
    async #isFileUnchanged(): Promise<boolean> {
        try {
            const st = await fs.stat(this.filePath);
            return (
                this.lastSyncStat !== null &&
                st.mtimeMs === this.lastSyncStat.mtimeMs &&
                st.size === this.lastSyncStat.size
            );
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                return this.lastSyncStat === null;
            }
            return false; // 其它 stat 异常：走慢路径重读兜底
        }
    }

    /**
     * 读取文件内容，并返回「读取前」捕获的 stat 快照。
     * 快照时间点早于读取，因此读取之后发生的变化一定会让下次 stat 检测
     * 失配（宁可多读一次，不可漏检）；ENOENT 视为空内容（文件尚未创建）。
     */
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
                // stat 成功但读取间隙文件被删除：等同文件不存在。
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

    /**
     * 读取磁盘文件并与 worker 中已装载的内容比较：
     *  - 首次：ensureInstance（创建 SWIPL wasm 模块并装载知识）；
     *  - 内容变化或 forceReload：rebuildInstance（替换 user 模块，清旧 clause
     *    与动态子句层）；
     *  - stat 未变化：连读取都跳过（快路径）。
     */
    async #syncFromFile(forceReload = false): Promise<void> {
        // 快路径：stat 未变化时跳过读取与重建（首次同步或强制重载不走）。
        if (!forceReload && this.initialized && (await this.#isFileUnchanged())) {
            return;
        }

        let content: string;
        let stat: FileStatSnapshot | null;
        try {
            ({ content, stat } = await this.#readFileStat());
        } catch (err) {
            // 读取失败：废弃快照，下次仍然重查，错误每次如实上抛。
            this.lastSyncStat = null;
            throw err;
        }
        this.lastSyncStat = stat;
        const hasContent = content.trim().length > 0;

        if (!this.initialized) {
            await this.workerClient.ensureInstance(
                this.workerKey,
                this.makeLoadSpec(hasContent, content),
            );
            this.initialized = true;
            this.loadedContent = content;

            Logger.debug(
                `[Prolog] 实例 [${this.filePath}] 已初始化`,
            );
            return;
        }

        if (!forceReload && this.loadedContent === content) return;

        try {
            await this.workerClient.rebuildInstance(
                this.workerKey,
                this.makeLoadSpec(hasContent, content),
            );
        } catch (err) {
            // rebuild 失败：worker 侧 user 模块可能已被清空（装载先清后装，
            // 失败时模块停留在空状态）。此处必须同时作废 stat 快照与
            // 已加载内容标记，否则：
            //   1) 下一次同步命中 stat 快路径直接返回，本实例从此在"空知识库"
            //      上执行所有 query/assert/retract，静默返回错误结果；
            //   2) 文件里真实的加载错误再也不复现（错误被永久吞掉）。
            // 作废后，后续每次同步都会重读文件并重试 rebuild，直到成功。
            this.lastSyncStat = null;
            this.loadedContent = null;
            throw err;
        }
        this.loadedContent = content;

        Logger.debug(
            forceReload
                ? `[Prolog] 实例 [${this.filePath}] 已按请求强制重载（动态子句层已清空）`
                : `[Prolog] 实例 [${this.filePath}] 已按最新文件重载`,
        );
    }

    /** 组装下发到 worker 的装载输入。 */
    private makeLoadSpec(hasContent: boolean, content: string): SwiplLoadSpec {
        return {
            filePath: this.filePath,
            basePath: this.basePath,
            source: hasContent ? content : null,
        };
    }

    private scheduleDestroy(): void {
        if (!this.isReusable()) return;
        if (this.closeTimer) return;

        this.closeTimer = setTimeout(() => {
            this.closeTimer = null;
            void this.destroyNow();
        }, this.closeGraceMs);

        // 不让销毁定时器阻止 Node 进程正常退出。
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
// Helpers
// ----------------------------------------------------------------------------

/**
 * 构造 session services 容器里用于寻址本 instance 的 type 字符串。
 *
 * 实例身份就是 .pl 文件路径；`swipl:` 前缀用于与其它服务类型隔离。
 */
export function makeSwiplServiceType(filePath: string): string {
    return `swipl:${makePrologFileKey(filePath)}`;
}

/**
 * 转发到 worker 的查询选项子集。
 * forceReload 是实例侧行为（触发 ensureReady(force)），不进线协议。
 */
function toWorkerQueryOptions(
    options?: PrologQueryOptions,
): SwiplWorkerQueryOptions {
    return {
        maxSolutions: options?.maxSolutions,
        once: options?.once,
    };
}
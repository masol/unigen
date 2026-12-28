// packages/main/src/libs/prolog/instance.ts
import type { ISessionServices } from '$types/blueprint/services.js';
import Logger from 'electron-log/main.js';
import { promises as fs } from 'node:fs';
import type { SwiplInstance } from './api.js';
import {
    getPrologMainFileFromBasePath,
    makePrologInstanceKey,
} from './paths.js';
import type {
    PrologQueryOptions,
    PrologQueryResult,
} from './types.js';
import type { SwiplWorkerTransport } from './worker-client.js';
import type { SwiplWorkerQueryOptions } from './worker/protocol.js';

/**
 * 管理器内部使用的实例协作面。
 * 对业务方仍然只暴露 `SwiplInstance`；生命周期相关方法只给管理器使用。
 */
export interface ManagedSwiplInstance extends SwiplInstance {
    ensureReady(): Promise<void>;
    isReusable(): boolean;
    tryRevive(): boolean;
    registerToSession(services: ISessionServices | null): void;
    destroyNow(): Promise<void>;
}

export interface SwiplInstanceImplConfig {
    readonly basePath: string;
    readonly instanceId: string;
    /** worker 侧实例槽位 key（`${逻辑 key}#${uuid}`）。 */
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

/**
 * 单个 Prolog 会话的客户端实现。
 *
 * 新模型（文件即真相）：
 *  - 不再有 clause 池 / SQLite / main.pl 快照；
 *  - `mainFile` 是 LLM 维护的 .pl 文件；
 *  - 每次 ensureReady / query 前读取文件内容，与上次已加载内容比较，
 *    变化则用 `rebuildInstance` 替换 worker 中的 user 模块；
 *  - 文件不存在视为空知识库（首次也走 ensureInstance(null)）。
 *
 * 并发：文件同步通过 `syncChain` 串行化，避免并发 query 同时触发
 * rebuild；query 本身不串行（与旧实现保持一致的 worker 并发行为）。
 */
class SwiplInstanceImpl implements ManagedSwiplInstance {
    readonly basePath: string;
    readonly instanceId: string;
    readonly type: string;

    private readonly workerKey: string;
    private readonly workerClient: SwiplWorkerTransport;
    private readonly closeGraceMs: number;
    private readonly onDestroyed: (instance: ManagedSwiplInstance) => void;
    private readonly mainFile: string;

    /** worker 侧是否已 ensureInstance 创建 SWIPL wasm 模块。 */
    private initialized = false;
    /** 上次成功加载到 worker 的文件文本。 */
    private loadedContent: string | null = null;
    /** 文件同步串行链。 */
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
        this.basePath = config.basePath;
        this.instanceId = config.instanceId;
        this.type = makeSwiplServiceType(config.basePath, config.instanceId);

        this.workerKey = config.workerKey;
        this.workerClient = config.workerClient;
        this.closeGraceMs = config.closeGraceMs;
        this.onDestroyed = config.onDestroyed;

        this.mainFile = getPrologMainFileFromBasePath(
            config.basePath,
            config.instanceId,
        );
    }

    // --------------------------------------------------------------------------
    // ManagedSwiplInstance
    // --------------------------------------------------------------------------

    ensureReady(): Promise<void> {
        if (!this.isReusable()) {
            return Promise.reject(
                new Error('[SwiplInstance] 实例正在销毁或已销毁'),
            );
        }
        return this.enqueueSync(() => this.#syncFromFile());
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

        // 排到同步链末尾：避免"销毁"与在途文件同步打架。
        this.destroyPromise = this.syncChain.then(async () => {
            try {
                await this.workerClient.releaseInstance(this.workerKey);
            } catch {
                // worker 可能已关闭或实例不存在；释放属于 best-effort。
            } finally {
                this.initialized = false;
                this.loadedContent = null;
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
        // 查询前确保 worker 中的 user 模块与磁盘文件一致。
        await this.ensureReady();
        return this.workerClient.query(
            this.workerKey,
            query,
            toWorkerQueryOptions(options),
        );
    }

    // --------------------------------------------------------------------------
    // 内部实现
    // --------------------------------------------------------------------------

    private enqueueSync<R>(fn: () => Promise<R>): Promise<R> {
        const task = this.syncChain.then(fn);
        // 不让任何调用方失败后污染链条：链始终向前走。
        this.syncChain = task.then(
            () => undefined,
            () => undefined,
        );
        return task;
    }

    async #readFileContent(): Promise<string> {
        try {
            return await fs.readFile(this.mainFile, 'utf8');
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'ENOENT') return '';
            throw err;
        }
    }

    /**
     * 读取磁盘文件并与 worker 中已加载的内容比较：
     *  - 首次：ensureInstance（创建 SWIPL wasm 模块）；
     *  - 内容变化：rebuildInstance（替换 user 模块，清旧 clause）；
     *  - 无变化：跳过。
     */
    async #syncFromFile(): Promise<void> {
        const content = await this.#readFileContent();
        const hasContent = content.trim().length > 0;

        if (!this.initialized) {
            await this.workerClient.ensureInstance(
                this.workerKey,
                hasContent ? content : null,
            );
            this.initialized = true;
            this.loadedContent = content;

            Logger.debug(
                `[Prolog] 实例 [${this.instanceId}] 已初始化，文件=${this.mainFile}`,
            );
            return;
        }

        if (this.loadedContent === content) return;

        await this.workerClient.rebuildInstance(
            this.workerKey,
            hasContent ? [content] : [],
        );
        this.loadedContent = content;

        Logger.debug(
            `[Prolog] 实例 [${this.instanceId}] 已按最新文件重载`,
        );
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
 * 具体编码走 `makePrologInstanceKey`，`swipl:` 前缀用于与其它服务类型隔离。
 */
export function makeSwiplServiceType(
    basePath: string,
    instanceId: string,
): string {
    return `swipl:${makePrologInstanceKey(basePath, instanceId)}`;
}

function toWorkerQueryOptions(
    options?: PrologQueryOptions,
): SwiplWorkerQueryOptions {
    return {
        maxSolutions: options?.maxSolutions,
        once: options?.once,
    };
}
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import pTimeout from 'p-timeout';
import {
    spawn as spawnThreadsWorker,
    Thread as ThreadsThread,
    Worker as ThreadsWorker,
} from 'threadsx';
import type { PrologQueryResult } from './types.js';
import type {
    SwiplLoadSpec,
    SwiplWorkerProtocol,
    SwiplWorkerQueryOptions,
} from './worker/protocol.js';

/**
 * spawn 一个 threadsx worker proxy，并一次性创建一个 raw ThreadsWorker。
 *
 * ⚠️ **不要给这个函数加显式返回类型**。`SwiplWorkerProxy` 定义为
 * `Awaited<ReturnType<typeof spawnSwiplWorker>>`——若本函数再显式声明
 * `Promise<SwiplWorkerProxy>` 返回类型，则与 `SwiplWorkerProxy` 形成类型
 * 环，TS 无法解开 → `SwiplWorkerProxy` 退化为 `any`，本模块所有基于它的
 * 类型推断（`this.workerPromise` 等）失效并连带报错。
 *
 * 该函数只做两件事：创建 raw worker、启动 spawn。失败时 terminate raw
 * ——`new ThreadsWorker(scriptPath)` 是同步创建的底层 Node Worker（继承
 * EventEmitter）并已被 threadsx 注册了 `message`/`error`/`exit` 监听器；
 * 若 spawn 失败时不 terminate raw，raw 会在 GC 前常驻、其监听器随之常驻，
 * 累积会触发 `MaxListenersExceededWarning`。
 */
async function spawnSwiplWorker(scriptPath: string) {
    const raw = new ThreadsWorker(scriptPath);
    try {
        return await spawnThreadsWorker<SwiplWorkerProtocol>(raw);
    } catch (err) {
        await safePromise(ThreadsThread.terminate(raw as unknown as ThreadsThread));
        throw err;
    }
}

type SwiplWorkerProxy = Awaited<ReturnType<typeof spawnSwiplWorker>>;

/**
 * 主进程侧对 worker 的传输抽象。
 *
 * `SwiplInstanceImpl` 只依赖本接口，不依赖具体线程实现，便于测试和替换。
 */
export interface SwiplWorkerTransport {
    ensureInstance(key: string, spec: SwiplLoadSpec): Promise<void>;

    rebuildInstance(key: string, spec: SwiplLoadSpec): Promise<void>;

    query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult>;

    assertClauses(key: string, clauses: readonly string[]): Promise<number>;

    retractClauses(key: string, targets: readonly string[]): Promise<number>;

    releaseInstance(key: string): Promise<void>;

    shutdown(): Promise<void>;
}

const DEFAULT_RPC_TIMEOUT_MS = 60_000;

/**
 * worker 进程的传输层客户端。
 * 负责 worker 的创建、RPC 超时、关闭；不持有任何项目级 Prolog 会话状态。
 */
export class SwiplWorkerClient implements SwiplWorkerTransport {
    private readonly resolveWorkerScript: () => string;
    private readonly rpcTimeoutMs: number;

    private workerPromise: Promise<SwiplWorkerProxy> | null = null;
    private disposed = false;

    constructor(resolveWorkerScript?: () => string, rpcTimeoutMs?: number) {
        this.resolveWorkerScript = resolveWorkerScript ?? resolveDefaultWorkerScript;
        this.rpcTimeoutMs = rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    }

    async ensureInstance(key: string, spec: SwiplLoadSpec): Promise<void> {
        const worker = await this.getWorker();
        await this.rpc(worker.ensureInstance(key, spec));
    }

    async rebuildInstance(key: string, spec: SwiplLoadSpec): Promise<void> {
        const worker = await this.getWorker();
        await this.rpc(worker.rebuildInstance(key, spec));
    }

    async query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult> {
        const worker = await this.getWorker();
        return this.rpc(worker.query(key, queryText, options));
    }

    async assertClauses(key: string, clauses: readonly string[]): Promise<number> {
        const worker = await this.getWorker();
        return this.rpc(worker.assertClauses(key, clauses));
    }

    async retractClauses(key: string, targets: readonly string[]): Promise<number> {
        const worker = await this.getWorker();
        return this.rpc(worker.retractClauses(key, targets));
    }

    async releaseInstance(key: string): Promise<void> {
        // 已 shutdown：无需（也无法）通知 worker，直接 no-op。
        // worker 从未 spawn 过：worker 侧没有该 key 的实例，同样无需通知。
        //
        // ⚠️ 不能省略这两条分支：`SwiplManager` 的 `FinalizationRegistry`
        // 回调是异步的，可能在 `shutdown()` 之后触发——原实现走 getWorker()
        // 会重新 spawn 一个全新 Worker，纯为了 `releaseInstance` 一次，
        // 既浪费资源又不断累积泄漏的 Worker。
        if (this.disposed) return;
        if (!this.workerPromise) return;

        const worker = await this.getWorker();
        await this.rpc(worker.releaseInstance(key));
    }

    async shutdown(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;

        const workerPromise = this.workerPromise;
        this.workerPromise = null;
        if (!workerPromise) return;

        try {
            const worker = await workerPromise;
            await safePromise(worker.shutdown());
            await ThreadsThread.terminate(worker);
        } catch {
            // worker 尚未就绪就 shutdown 的场景：忽略错误。
            // 注意：spawnSwiplWorker 内部已在失败路径 terminate raw，
            // 此处无需再管 raw。
        }
    }

    // --------------------------------------------------------------------------

    private getWorker(): Promise<SwiplWorkerProxy> {
        if (this.disposed) {
            throw new Error('[SwiplWorkerClient] 服务已 shutdown，无法继续调用');
        }

        if (!this.workerPromise) {
            const scriptPath = this.resolveWorkerScript();
            this.workerPromise = spawnSwiplWorker(scriptPath).catch((err) => {
                this.workerPromise = null;
                throw err;
            });
        }
        return this.workerPromise;
    }

    private async rpc<T>(promise: Promise<T>): Promise<T> {
        if (this.rpcTimeoutMs <= 0) return promise;
        return pTimeout(promise, { milliseconds: this.rpcTimeoutMs });
    }
}

/**
 * 定位同目录的 swipl.worker.js。
 *
 * 主进程产物是 ESM，无 __dirname；用 import.meta.url 还原当前 chunk 目录：
 *
 *   dist/index.js            ← 主进程入口
 *   dist/swipl.worker.js     ← vite 多入口构建输出的 worker
 *
 * ⚠️ 若改换 output.format 或输出目录，两处必须同步：
 *   - vite.config.js 的 rollupOptions.output
 *   - 这里的文件名拼接
 */
function resolveDefaultWorkerScript(): string {
    const here = nodePath.dirname(fileURLToPath(import.meta.url));
    return nodePath.join(here, 'swipl.worker.js');
}

async function safePromise(inner: Promise<unknown>): Promise<void> {
    try {
        await inner;
    } catch {
        /* swallow */
    }
}
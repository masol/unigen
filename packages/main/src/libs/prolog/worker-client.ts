import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import pTimeout from 'p-timeout';
import {
    spawn as spawnThreadsWorker,
    Thread as ThreadsThread,
    Worker as ThreadsWorker,
} from 'threadsx';
import type {
    PrologProofResult,
    PrologQueryResult,
    PrologValidationReport,
} from './types.js';
import type {
    SwiplWorkerProtocol,
    SwiplWorkerQueryOptions,
} from './worker/protocol.js';

/**
 * 从 `spawnThreadsWorker` 得到的 proxy 类型。
 *
 * 注意：**不能用** `Promise<SwiplWorkerProtocol>` 来标注它 —— 因为
 * `spawn<T>()` 返回的是 `Promise<ProxyThread<T>>`，它包了一层 `Thread`
 * 生命周期接口（`Thread.terminate()` 需要的正是这一层）。`SwiplWorkerProtocol`
 * 不含 `Thread` 接口，会让 `ThreadsThread.terminate(worker)` 报错。
 */
async function spawnSwiplWorker(scriptPath: string) {
    const raw = new ThreadsWorker(scriptPath);
    return spawnThreadsWorker<SwiplWorkerProtocol>(raw);
}

type SwiplWorkerProxy = Awaited<ReturnType<typeof spawnSwiplWorker>>;

/**
 * 主进程侧对 worker 的传输抽象。
 *
 * `SwiplInstanceImpl` 只依赖本接口，不依赖具体线程实现，便于测试和替换。
 */
export interface SwiplWorkerTransport {
    ensureInstance(key: string, mainPlSource: string | null): Promise<void>;

    rebuildInstance(key: string, sources: readonly string[]): Promise<void>;

    query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult>;

    validate(
        key: string,
        sources?: readonly string[],
    ): Promise<PrologValidationReport>;

    explain(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologProofResult>;

    releaseInstance(key: string): Promise<void>;

    shutdown(): Promise<void>;
}

const DEFAULT_RPC_TIMEOUT_MS = 60_000;

/**
 * worker 进程的传输层客户端。
 *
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

    async ensureInstance(key: string, mainPlSource: string | null): Promise<void> {
        const worker = await this.getWorker();
        await this.rpc(worker.ensureInstance(key, mainPlSource));
    }

    async rebuildInstance(key: string, sources: readonly string[]): Promise<void> {
        const worker = await this.getWorker();
        await this.rpc(worker.rebuildInstance(key, sources));
    }

    async query(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologQueryResult> {
        const worker = await this.getWorker();
        return this.rpc(worker.query(key, queryText, options));
    }

    async validate(
        key: string,
        sources?: readonly string[],
    ): Promise<PrologValidationReport> {
        const worker = await this.getWorker();
        return this.rpc(worker.validate(key, sources));
    }

    async explain(
        key: string,
        queryText: string,
        options: SwiplWorkerQueryOptions,
    ): Promise<PrologProofResult> {
        const worker = await this.getWorker();
        return this.rpc(worker.explain(key, queryText, options));
    }

    async releaseInstance(key: string): Promise<void> {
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
        }
    }

    // --------------------------------------------------------------------------

    private getWorker(): Promise<SwiplWorkerProxy> {
        if (this.disposed) {
            throw new Error('[SwiplWorkerClient] 服务已 shutdown，无法继续调用');
        }

        if (!this.workerPromise) {
            const scriptPath = this.resolveWorkerScript();
            this.workerPromise = spawnSwiplWorker(scriptPath).catch(err => {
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
 * 主进程产物是 ESM（vite.config.js 显式 output.format = "es"），
 * ESM 环境下没有 __dirname，改用 import.meta.url 还原当前 chunk 的
 * 绝对目录，再拼接 worker 文件名：
 *
 *   dist/index.js                    ← 主进程入口
 *   dist/swipl.worker.js             ← vite 多入口构建输出的 worker
 *
 * 两者同层，由 rollupOptions.input 显式声明。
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
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import pTimeout from 'p-timeout';
import {
    spawn as spawnThreadsWorker,
    Thread as ThreadsThread,
    Worker as ThreadsWorker,
} from 'threadsx';
import type { SwiplInstance, SwiplService } from './api.js';
import { getPrologMainFileFromBasePath } from './paths.js';
import type {
    PrologClause,
    PrologProofResult,
    PrologQueryOptions,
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
 *
 * 这里用模块级非泛型 helper 的返回类型来做类型推导，
 * 避免依赖 `ReturnType<typeof spawn<...>>` 的 instantiation-expression 写法
 * （TS 4.7+ 才支持）。
 */
async function spawnSwiplWorker(scriptPath: string) {
    const raw = new ThreadsWorker(scriptPath);
    return spawnThreadsWorker<SwiplWorkerProtocol>(raw);
}

type SwiplWorkerProxy = Awaited<ReturnType<typeof spawnSwiplWorker>>;

/**
 * SwiplManager 构造选项。
 */
export interface SwiplManagerOptions {
    /**
     * 自定义 swipl worker 脚本路径解析器。
     *
     * 默认：`path.join(__dirname, 'swipl.worker.js')`。
     * 当你的构建把 worker 放到别处时，覆盖此项。
     */
    readonly resolveWorkerScript?: () => string;

    /**
     * 主进程侧对 worker RPC 的默认超时（毫秒）；0 表示不超时。
     * 默认 60000（60s）。
     *
     * 注意：这只是**主进程 proxy 侧**的超时，用于防止 worker 崩溃后
     * 悬空的 Promise 让上层卡住。worker 内部是同步 CPU-bound 的执行，
     * 到点杀不掉（只能等它回来）。真正的硬 active kill 需要 terminate。
     */
    readonly rpcTimeoutMs?: number;
}

const DEFAULT_RPC_TIMEOUT_MS = 60_000;

export class SwiplManager implements SwiplService {
    private readonly instances = new Map<string, SwiplInstanceImpl>();
    private workerPromise: Promise<SwiplWorkerProxy> | null = null;
    private disposed = false;
    private readonly resolveWorkerScript: () => string;
    private readonly rpcTimeoutMs: number;

    constructor(options: SwiplManagerOptions = {}) {
        this.resolveWorkerScript = options.resolveWorkerScript ?? resolveDefaultWorkerScript;
        this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    }

    async ensureSwipl(basePath: string, instanceId?: string): Promise<SwiplInstance> {
        this.assertNotDisposed();
        const id = instanceId ?? 'default';
        const key = makeInstanceKey(basePath, id);

        let instance = this.instances.get(key);
        if (!instance) {
            instance = new SwiplInstanceImpl({
                key,
                basePath,
                instanceId: id,
                getWorker: () => this.getWorker(),
                rpcTimeoutMs: this.rpcTimeoutMs,
            });
            this.instances.set(key, instance);
        }

        try {
            await instance.ensureReady();
        } catch (err) {
            // 首次加载失败：移除坏实例，下次调用可重试
            if (this.instances.get(key) === instance) {
                this.instances.delete(key);
            }
            throw err;
        }

        return instance;
    }

    async releaseSwipl(basePath: string, instanceId?: string): Promise<void> {
        const id = instanceId ?? 'default';
        const key = makeInstanceKey(basePath, id);

        const instance = this.instances.get(key);
        if (!instance) return;
        this.instances.delete(key);

        try {
            const worker = await this.tryGetWorker();
            if (worker) {
                await worker.releaseInstance(key);
            }
        } catch {
            // 释放失败不致命：worker 可能已经退出，或实例从未真正在 worker 中创建。
        }

        await instance.dispose().catch(() => {
            /* swallow */
        });
    }

    async shutdown(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;

        // 先释放所有 instance。
        const instances = [...this.instances.values()];
        this.instances.clear();
        for (const inst of instances) {
            await inst.dispose().catch(() => {
                /* swallow */
            });
        }

        // 再关闭 worker。
        const workerPromise = this.workerPromise;
        this.workerPromise = null;
        if (!workerPromise) return;

        try {
            const worker = await workerPromise;
            await safePromise(worker.shutdown());
            // 这里 `worker` 的类型是 SwiplWorkerProxy（含 Thread 接口），
            // 所以可以直接传给 Thread.terminate。
            await ThreadsThread.terminate(worker);
        } catch {
            // worker 尚未就绪就 shutdown 的兑场景：忽略错误。
        }
    }

    // --------------------------------------------------------------------------

    private assertNotDisposed(): void {
        if (this.disposed) {
            throw new Error('[SwiplManager] 服务已 shutdown，无法继续调用');
        }
    }

    private getWorker(): Promise<SwiplWorkerProxy> {
        this.assertNotDisposed();

        if (!this.workerPromise) {
            const scriptPath = this.resolveWorkerScript();
            this.workerPromise = spawnSwiplWorker(scriptPath).catch(err => {
                this.workerPromise = null;
                throw err;
            });
        }
        return this.workerPromise;
    }

    private async tryGetWorker(): Promise<SwiplWorkerProxy | null> {
        if (this.workerPromise) {
            try {
                return await this.workerPromise;
            } catch {
                return null;
            }
        }
        return null;
    }
}

// ----------------------------------------------------------------------------
// 单项目实例实现
// ----------------------------------------------------------------------------

interface SwiplInstanceImplConfig {
    key: string;
    basePath: string;
    instanceId: string;
    getWorker: () => Promise<SwiplWorkerProtocol>;
    rpcTimeoutMs: number;
}

class SwiplInstanceImpl implements SwiplInstance {
    readonly basePath: string;
    readonly instanceId: string;

    private readonly key: string;
    private readonly getWorker: () => Promise<SwiplWorkerProtocol>;
    private readonly rpcTimeoutMs: number;
    private readonly mainFile: string;

    /**
     * 内存中的 clause 池（id → PrologClause）。
     *
     * - 通过 `assertClause` 加入的 clause 会在这里被跟踪；
     * - `loadProject` 读入 pl 文件后，如果 DB 尚未接入，则这个池会
     *   先被置为空——**第一次 `assertClause` 时会把 pl 文件重写为“只有
     *   新 clause”**，旧的内容会被丢弃。请尽快按 DB 接入；
     * - 一旦 DB 接入，从 DB 读出完整 clause list 后，把本池填充即可。
     */
    private readonly clauses = new Map<string, PrologClause>();

    /**
     * 首次加载时从 pl 文件读取到的完整源文本。
     * 它充当“DB 接入前的 existing source”的暂存位。
     */
    private existingBlob: string | null = null;

    private readyPromise: Promise<void> | null = null;

    constructor(config: SwiplInstanceImplConfig) {
        this.key = config.key;
        this.basePath = config.basePath;
        this.instanceId = config.instanceId;
        this.getWorker = config.getWorker;
        this.rpcTimeoutMs = config.rpcTimeoutMs;
        this.mainFile = getPrologMainFileFromBasePath(config.basePath);
    }

    /**
     * 若尚未就绪则返回触发初始化的 Promise；否则等待上一次或就绪状态。
     */
    ensureReady(): Promise<void> {
        if (this.readyPromise) return this.readyPromise;
        this.readyPromise = this.doInitialLoad().catch(err => {
            this.readyPromise = null;
            throw err;
        });
        return this.readyPromise;
    }

    async loadProject(): Promise<void> {
        // 强制重新加载（清空当前状态与缓存）
        this.readyPromise = null;
        this.clauses.clear();
        this.existingBlob = null;
        await this.ensureReady();
    }

    async assertClause(clause: PrologClause): Promise<void> {
        await this.ensureReady();

        if (this.clauses.has(clause.id)) {
            throw new Error(`[SwiplInstance] assertClause: id 已存在: ${clause.id}`);
        }

        // TODO(db): 在此处写入数据库。
        //   - 应包含：id、kind、functor、arity、source、description、meta
        //   - 若写入 DB 失败：应保证本地内存和 pl 文件不被污染（可先 DB 成功再往下走）

        this.clauses.set(clause.id, clause);
        await this.flush();
    }

    async retractClause(clauseId: string): Promise<void> {
        await this.ensureReady();

        if (!this.clauses.has(clauseId)) {
            // 可能来自旧 pl 文件（无 id）或 DB 已删除但本地未同步。
            // TODO(db): 从数据库按 id 删除；若成功，应以 DB 的完整 clause list 为准重新加载。
            throw new Error(
                `[SwiplInstance] retractClause: 未在内存 clause 池找到 id=${clauseId}. ` +
                `（来自老旧 pl 文件的 clause 无 id；接入 DB 后请走 rebuildFrom）`,
            );
        }

        // TODO(db): 从数据库删除该 id 记录。
        this.clauses.delete(clauseId);
        await this.flush();
    }

    async rebuildFrom(clauses: readonly PrologClause[]): Promise<void> {
        await this.ensureReady();

        // TODO(db): 用 clauses 覆盖数据库中的项目知识库（删除旧行 + 插入新行）。

        this.clauses.clear();
        for (const c of clauses) {
            if (this.clauses.has(c.id)) {
                throw new Error(`[SwiplInstance] rebuildFrom: 存在重复 id: ${c.id}`);
            }
            this.clauses.set(c.id, c);
        }
        this.existingBlob = null; // 从此以后以 clause 池为唯一真相源
        await this.flush();
    }

    async query(query: string, options?: PrologQueryOptions): Promise<PrologQueryResult> {
        await this.ensureReady();
        const worker = await this.getWorker();
        const workerOptions = toWorkerQueryOptions(options);
        return this.rpc(worker.query(this.key, query, workerOptions));
    }

    async validate(): Promise<PrologValidationReport> {
        await this.ensureReady();
        const worker = await this.getWorker();
        return this.rpc(worker.validate(this.key));
    }

    async explain(query: string, options?: PrologQueryOptions): Promise<PrologProofResult> {
        await this.ensureReady();
        const worker = await this.getWorker();
        const workerOptions = toWorkerQueryOptions(options);
        return this.rpc(worker.explain(this.key, query, workerOptions));
    }

    async dispose(): Promise<void> {
        this.readyPromise = null;
        this.clauses.clear();
        this.existingBlob = null;
    }

    // --------------------------------------------------------------------------

    private async doInitialLoad(): Promise<void> {
        const worker = await this.getWorker();

        let initialSource: string | null = null;
        try {
            const text = await fs.readFile(this.mainFile, 'utf8');
            initialSource = text;
        } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'ENOENT') throw err;
            // 文件不存在：视为空知识库。首次写入时会创建它。
        }

        this.existingBlob = initialSource;

        // TODO(db): 接入 DB 后，这里改为：
        //   const clauses = await db.listProjectClauses(this.basePath);
        //   // 填充 this.clauses / 调用 rebuildFrom(clauses)
        // 并移除对 pl 文件直接读取的 fallback。

        await this.rpc(worker.ensureInstance(this.key, initialSource));
    }

    /**
     * 把当前内存状态 flush 到磁盘 + worker。
     *
     * 当前 truth 由：
     *  - `existingBlob`（首次加载时从 pl 文件读入的文本；尚未接 DB 时的 fallback）
     *  - `clauses.values()`（通过 assert / rebuildFrom 加入的 clause）
     * 共同构成。`existingBlob` 若是 null 则不参与。
     */
    private async flush(): Promise<void> {
        const sources: string[] = [];
        if (this.existingBlob && this.existingBlob.trim().length > 0) {
            sources.push(this.existingBlob);
        }
        for (const c of this.clauses.values()) {
            sources.push(c.source);
        }

        // 1. 原子写入 main.pl
        const content = sources.join('\n') + '\n';
        await writeFileAtomic(this.mainFile, content);

        // 2. 通知 worker 全量重建
        const worker = await this.getWorker();
        await this.rpc(worker.rebuildInstance(this.key, sources));
    }

    private async rpc<T>(promise: Promise<T>): Promise<T> {
        if (this.rpcTimeoutMs <= 0) return promise;
        return pTimeout(promise, { milliseconds: this.rpcTimeoutMs });
    }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function makeInstanceKey(basePath: string, instanceId: string): string {
    return `${basePath}::${instanceId}`;
}

function toWorkerQueryOptions(options?: PrologQueryOptions): SwiplWorkerQueryOptions {
    return {
        maxSolutions: options?.maxSolutions,
        once: options?.once,
    };
}

function resolveDefaultWorkerScript(): string {
    // CJS 构建里 __dirname 可用；ESM 构建里没有 __dirname，请自定义。
    if (typeof __dirname === 'string' && __dirname.length > 0) {
        return nodePath.join(__dirname, 'swipl.worker.js');
    }
    throw new Error(
        '[SwiplManager] 无法自动解析 swipl worker 脚本路径（当前运行环境无 __dirname）；' +
        '请通过 `SwiplManagerOptions.resolveWorkerScript` 提供自定义解析器。',
    );
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
    await fs.mkdir(nodePath.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    await fs.writeFile(tmpPath, content, 'utf8');
    try {
        await fs.rename(tmpPath, filePath);
    } catch (err) {
        await fs.unlink(tmpPath).catch(() => {
            /* swallow */
        });
        throw err;
    }
}

async function safePromise(inner: Promise<unknown>): Promise<void> {
    try {
        await inner;
    } catch {
        /* swallow */
    }
}
import type { ISessionServices } from '$types/blueprint/services.js';
import { promises as fs } from 'node:fs';
import type {
    AssertClausesOptions,
    AssertClausesResult,
    PrologRejectedClause,
    SwiplInstance,
} from './api.js';
import { normalizeClausePart, toPrologSource } from './clauses.js';
import { getPrologMainFileFromBasePath } from './paths.js';
import type {
    PrologClause,
    PrologProofResult,
    PrologQueryOptions,
    PrologQueryResult,
    PrologValidationReport,
} from './types.js';
import type { SwiplWorkerTransport } from './worker-client.js';
import type { SwiplWorkerQueryOptions } from './worker/protocol.js';

/**
 * 管理器内部使用的实例协作面。
 *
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
    readonly key: string;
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
 * 职责边界：
 *  - 维护项目级 clause 池、pl 文件加载与 flush；
 *  - 作为 `ISessionService` 参与会话生命周期；
 *  - 通过 `SwiplWorkerTransport` 访问 worker，不直接管理线程。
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

    /**
     * 内存中的 clause 池，键 ＝ 规范化后的 head。
     *
     * - 通过 `assertClauses` 加入的 clause 在这里被跟踪；
     * - `loadProject` 读入 pl 文件后，如果 DB 尚未接入，这个池会被清空——
     *   只有 `existingBlob` 保持原文件内容作为 fallback；
     * - 一旦 DB 接入，从 DB 读出完整 clause list 后填充本池即可。
     */
    private readonly clauses = new Map<string, PrologClause>();

    /**
     * 首次加载时从 pl 文件读到的完整源文本。
     * 它充当"DB 接入前的 existing source"的暂存位。
     */
    private existingBlob: string | null = null;

    private readyPromise: Promise<void> | null = null;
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
        this.type = makeSwiplServiceType(config.key);
        this.workerKey = config.workerKey;
        this.workerClient = config.workerClient;
        this.closeGraceMs = config.closeGraceMs;
        this.onDestroyed = config.onDestroyed;
        this.mainFile = getPrologMainFileFromBasePath(config.basePath);
    }

    // --------------------------------------------------------------------------
    // ManagedSwiplInstance
    // --------------------------------------------------------------------------

    ensureReady(): Promise<void> {
        if (!this.isReusable()) {
            return Promise.reject(new Error('[SwiplInstance] 实例正在销毁或已销毁'));
        }
        if (this.readyPromise) return this.readyPromise;

        this.readyPromise = this.doInitialLoad().catch(err => {
            this.readyPromise = null;
            throw err;
        });
        return this.readyPromise;
    }

    isReusable(): boolean {
        return !this.destroyed && this.destroyPromise === null;
    }

    tryRevive(): boolean {
        if (!this.isReusable()) return false;
        this.clearCloseTimer();
        return true;
    }

    /**
     * 注册到当前会话服务容器。
     *
     * 注意：`ISessionServices` 当前没有 `unregister()`。若容器中已存在同 type
     * 的服务但不是本实例，无法安全替换；这里不重复注册以避免冲突。
     */
    registerToSession(services: ISessionServices | null): void {
        if (!services) return;

        const existing = services.get(this.type);
        if (existing === this) return;
        if (existing !== null) return;

        if (services.register(this)) {
            this.sessionRegistrations += 1;
        }
    }

    destroyNow(): Promise<void> {
        if (this.destroyPromise) return this.destroyPromise;

        this.clearCloseTimer();

        this.destroyPromise = (async () => {
            try {
                await this.workerClient.releaseInstance(this.workerKey);
            } catch {
                // worker 可能已关闭或实例不存在；释放属于 best-effort。
            } finally {
                this.clauses.clear();
                this.existingBlob = null;
                this.readyPromise = null;
                this.sessionRegistrations = 0;
                this.destroyed = true;
                this.onDestroyed(this);
            }
        })();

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

    async loadProject(): Promise<void> {
        this.assertReusable();

        this.readyPromise = null;
        this.clauses.clear();
        this.existingBlob = null;

        // 先释放旧 worker 实例，确保随后 ensureInstance 会重新创建并加载文件；
        // 同时也能清掉旧实例内存中的知识库。
        await this.workerClient.releaseInstance(this.workerKey);
        await this.ensureReady();
    }

    async assertClauses(
        clauses: readonly PrologClause[],
        options?: AssertClausesOptions,
    ): Promise<AssertClausesResult> {
        await this.ensureReady();

        const onExisting = options?.onExisting ?? 'reject';
        const runValidation = options?.runValidation ?? true;

        const accepted: PrologClause[] = [];
        const rejected: PrologRejectedClause[] = [];

        for (const clause of clauses) {
            const head = normalizeClausePart(clause.head);

            if (this.clauses.has(head)) {
                if (onExisting === 'reject') {
                    rejected.push({ head, reason: 'exists', clause });
                    continue;
                }
                if (onExisting === 'skip') {
                    continue;
                }
                // replace
                this.clauses.delete(head);
            }

            // TODO(db): 写入数据库（以 head 为唯一键，重复即失败）。
            this.clauses.set(head, clause);
            accepted.push(clause);
        }

        if (accepted.length > 0) {
            await this.flush();
        }

        // 冲突检查：只有确实发生写入（＝知识库被改动）时才值得跑一次。
        // 若调用方传 runValidation=false，跳过并回一个健康报告。
        const validation: PrologValidationReport =
            runValidation && accepted.length > 0
                ? await this.validate()
                : { ok: true, issues: [] };

        return { accepted, rejected, validation };
    }

    async retractClause(head: string): Promise<void> {
        await this.ensureReady();

        const key = normalizeClausePart(head);
        if (!this.clauses.has(key)) {
            // 可能来自旧 pl 文件（无规范化 head），或 DB 已删除但本地未同步。
            // TODO(db): 从数据库按 head 删除；若成功，以 DB 的完整 clause list 为准重新加载。
            throw new Error(
                `[SwiplInstance] retractClause: 未在内存 clause 池找到 head="${head}"。` +
                `（来自老旧 pl 文件的 clause 无规范化 head；接入 DB 后请走 rebuildFrom）`,
            );
        }

        // TODO(db): 从数据库删除该 head 记录。
        this.clauses.delete(key);
        await this.flush();
    }

    async rebuildFrom(clauses: readonly PrologClause[]): Promise<void> {
        await this.ensureReady();

        // TODO(db): 用 clauses 覆盖数据库中的项目知识库（删除旧行 + 插入新行）。

        this.clauses.clear();
        for (const c of clauses) {
            const head = normalizeClausePart(c.head);
            if (this.clauses.has(head)) {
                throw new Error(`[SwiplInstance] rebuildFrom: 存在重复 head: ${head}`);
            }
            this.clauses.set(head, c);
        }
        this.existingBlob = null; // 从此以后以 clause 池为唯一真相源
        await this.flush();
    }

    async query(query: string, options?: PrologQueryOptions): Promise<PrologQueryResult> {
        await this.ensureReady();
        return this.workerClient.query(
            this.workerKey,
            query,
            toWorkerQueryOptions(options),
        );
    }

    async validate(): Promise<PrologValidationReport> {
        await this.ensureReady();
        return this.workerClient.validate(this.workerKey);
    }

    async explain(query: string, options?: PrologQueryOptions): Promise<PrologProofResult> {
        await this.ensureReady();
        return this.workerClient.explain(
            this.workerKey,
            query,
            toWorkerQueryOptions(options),
        );
    }

    // --------------------------------------------------------------------------

    private assertReusable(): void {
        if (!this.isReusable()) {
            throw new Error('[SwiplInstance] 实例正在销毁或已销毁');
        }
    }

    private async doInitialLoad(): Promise<void> {
        let initialSource: string | null = null;

        try {
            initialSource = await fs.readFile(this.mainFile, 'utf8');
        } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'ENOENT') throw err;
            // 文件不存在：视为空知识库。
        }

        this.existingBlob = initialSource;

        // TODO(db): 接入 DB 后，这里改为：
        //   const clauses = await db.listProjectClauses(this.basePath);
        //   // 填充 this.clauses，然后 rebuildFrom
        // 移除对 pl 文件直接读取的 fallback。

        await this.workerClient.ensureInstance(this.workerKey, initialSource);
    }

    /**
     * 把当前内存状态 flush 到磁盘 + worker。
     *
     * 当前 truth 由：
     *  - `existingBlob`（首次加载时从 pl 文件读入的文本；尚未接 DB 时的 fallback）
     *  - `clauses.values()`（已结构化的 clause 池）
     * 共同构成。`existingBlob` 若是 null 则不参与。
     */
    private async flush(): Promise<void> {
        const sources: string[] = [];
        if (this.existingBlob && this.existingBlob.trim().length > 0) {
            sources.push(this.existingBlob);
        }
        for (const c of this.clauses.values()) {
            sources.push(toPrologSource(c));
        }

        // 1. 原子写入 main.pl
        const content = sources.length > 0 ? sources.join('\n') + '\n' : '';
        await writeFileAtomic(this.mainFile, content);

        // 2. 通知 worker 全量重建
        if (sources.length === 0) {
            // worker 侧当前没有“清空 sources”的显式协议；释放后重新创建可确保
            // 内存中的旧知识库不会残留。
            await this.workerClient.releaseInstance(this.workerKey);
            await this.workerClient.ensureInstance(this.workerKey, null);
        } else {
            await this.workerClient.rebuildInstance(this.workerKey, sources);
        }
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

function makeSwiplServiceType(key: string): string {
    return `swipl:${key}`;
}

function toWorkerQueryOptions(options?: PrologQueryOptions): SwiplWorkerQueryOptions {
    return {
        maxSolutions: options?.maxSolutions,
        once: options?.once,
    };
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
    await fs.mkdir(nodePathDirname(filePath), { recursive: true });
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

/** 避免 instance.ts 为单个 dirname 调用引入整个 node:path（与 paths.ts 解耦）。 */
function nodePathDirname(filePath: string): string {
    const sepIndex = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    return sepIndex >= 0 ? filePath.slice(0, sepIndex) : '.';
}
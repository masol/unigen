import { acquireProjectWithNull } from '$libs/project/acquire.js';
import { PrjDB } from '$libs/project/controllers/drizzle/index.js';
import { getRunnerContextWithNull } from '$libs/project/controllers/tls.js';
import { randomUUID } from 'node:crypto';
import type { SwiplInstance, SwiplService } from './api.js';
import {
    createSwiplInstance,
    type ManagedSwiplInstance,
} from './instance.js';
import { makePrologInstanceKey } from './paths.js';
import { PrologStore } from './store.js';
import {
    SwiplWorkerClient,
    type SwiplWorkerTransport,
} from './worker-client.js';

export interface SwiplManagerOptions {
    readonly resolveWorkerScript?: () => string;
    readonly rpcTimeoutMs?: number;
    readonly closeGraceMs?: number;
}

const DEFAULT_CLOSE_GRACE_MS = 5 * 60_000;

export class SwiplManager implements SwiplService {
    private readonly workerClient: SwiplWorkerTransport;
    private readonly closeGraceMs: number;

    private readonly instanceRefs = new Map<
        string,
        WeakRef<ManagedSwiplInstance>
    >();

    /**
     * 实例被 GC 回收时的兜底清理。
     *
     * 为什么需要：`instanceRefs` 只持有 `WeakRef`，实例的**强**引用来自
     * session services 容器（`registerToSession`）。若 `ensureSwipl` 是在
     * 没有任何 runner context（没有 services 容器）的语境被调用，或容器
     * 拒绝覆盖已销毁实例的旧槽位（`register()` 返回 false），实例就只剩
     * 弱引用 —— 被 GC 后 `destroyNow()` 永远不会执行，而 worker 侧
     * `SwiplHost.instances` 里的 SWIPL wasm 实例（key = `workerKey`，含随机
     * UUID）会永久驻留，造成不可回收的泄漏（每个 6MB 级）。
     *
     * heldValue 里只放**纯字符串** + 一个 WeakRef（不含实例本身的引用，
     * 否则 finalizer 永远不会触发）；释放走 fire-and-forget，失败吞掉。
     */
    private readonly finalizer: FinalizationRegistry<{
        readonly key: string;
        readonly workerKey: string;
        readonly ref: WeakRef<ManagedSwiplInstance>;
    }>;

    private disposed = false;

    constructor(options: SwiplManagerOptions = {}) {
        this.closeGraceMs = Math.max(
            0,
            options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS,
        );
        this.workerClient = new SwiplWorkerClient(
            options.resolveWorkerScript,
            options.rpcTimeoutMs,
        );

        this.finalizer = new FinalizationRegistry(
            ({ key, workerKey, ref }) => {
                if (this.instanceRefs.get(key) === ref) {
                    this.instanceRefs.delete(key);
                }
                // 兜底释放 worker 侧的 SWIPL wasm 实例（见字段注释）。
                // 已 shutdown / worker 异常时 releaseInstance 会 reject，
                // 直接吞掉 —— 这是 best-effort 清理，不能影响 GC 回调。
                void this.workerClient
                    .releaseInstance(workerKey)
                    .catch(() => {
                        /* best-effort */
                    });
            },
        );
    }

    async ensureSwipl(
        basePath: string,
        instanceId?: string,
    ): Promise<SwiplInstance> {
        this.assertNotDisposed();

        // 真相源在 SQLite，instance 创建需要项目 PrjDB。
        //
        // resolvePrjDBOrThrow 内部会 `ensureOpen()`：投石问路
        // 时（用户还没在该项目里写过任何事实/规则）如果项目 db.sqlite 不
        // 存在，会按 on-demand 原则自动建库，而不是把 precondition 抛给
        // 上层 —— 这与"被动 / create on demand"的总体原则一致。
        const prjDB = await this.resolvePrjDBOrThrow();

        // 空串 / 纯空白按"未指定"处理，统一归一化到 'default'。
        // 否则会一路传到 PrologStore / PrjDB（ensureInstanceRow 对空
        // instanceId 会直接 throw），让 LLM 看到基础设施错误。
        const id = instanceId?.trim() || 'default';
        const key = makePrologInstanceKey(basePath, id);

        const existingRef = this.instanceRefs.get(key);
        let instance = existingRef?.deref();

        if (existingRef && !instance) {
            this.instanceRefs.delete(key);
        }

        if (instance && !instance.isReusable()) {
            if (this.instanceRefs.get(key) === existingRef) {
                this.instanceRefs.delete(key);
            }
            instance = undefined;
        }

        if (!instance) {
            instance = this.createInstance(key, basePath, id, prjDB);
        }

        if (!instance.tryRevive()) {
            if (this.instanceRefs.get(key)?.deref() === instance) {
                this.instanceRefs.delete(key);
            }
            instance = this.createInstance(key, basePath, id, prjDB);
            instance.tryRevive();
        }

        const services = getRunnerContextWithNull()?.services ?? null;

        try {
            await instance.ensureReady();
        } catch (err) {
            if (this.instanceRefs.get(key)?.deref() === instance) {
                this.instanceRefs.delete(key);
            }
            await instance.destroyNow().catch(() => {
                /* swallow */
            });
            throw err;
        }

        // 主动向当前 runner 的 services 容器注册自己：否则容器关闭时不会
        // 收到 close() 通知，实例永远进不了销毁缓冲（详见 instance.ts
        // registerToSession 的说明）。
        instance.registerToSession(services);
        return instance;
    }

    async releaseSwipl(
        basePath: string,
        instanceId?: string,
    ): Promise<void> {
        const id = instanceId?.trim() || 'default';
        const key = makePrologInstanceKey(basePath, id);

        const ref = this.instanceRefs.get(key);
        if (!ref) return;

        const instance = ref.deref();
        if (!instance) {
            this.instanceRefs.delete(key);
            return;
        }

        await instance.destroyNow();
    }

    async shutdown(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;

        const instances: ManagedSwiplInstance[] = [];
        for (const ref of this.instanceRefs.values()) {
            const inst = ref.deref();
            if (inst) instances.push(inst);
        }
        this.instanceRefs.clear();

        // 先关闭 worker，随后实例的 release 会快速失败并被吞掉，仅执行本地清理。
        await this.workerClient.shutdown();
        await Promise.allSettled(
            instances.map(inst => inst.destroyNow()),
        );
    }

    // --------------------------------------------------------------------------

    private assertNotDisposed(): void {
        if (this.disposed) {
            throw new Error(
                '[SwiplManager] 服务已 shutdown，无法继续调用',
            );
        }
    }

    /**
     * 解析当前项目上下文，并保证其 PrjDB 已处于打开状态（create on demand）。
     *
     * 上下文解析走 `acquireProjectWithNull()`，与 tool 层 `acquireProject()`
     * 完全同口径：优先 runner TLS 的 `ctx.prj`，缺失时兜底取全局 current
     * project。
     *   - tool 调用链：TLS 必然存在（runner context），二者等价；
     *   - 系统初始化 / 后台任务：可能没有 TLS，但存在 current project，
     *     也能解析到正确项目（不再误抛"必须在 runner context 内调用"）。
     * 两处都为空时才视为"确实不在任何项目语境"，直接抛错，不静默。
     *
     * 为什么在这里 ensureOpen：
     *   - `SwiplManager.ensureSwipl` 是 LLM 触达 sqlite 真相源最早期入口
     *     （prolog_assert / prolog_query 都会走到这里）；
     *   - 若 PrjDB 未 open 而直接 `listPrologClauses` 之类，`ensureDB()`
     *     会抛 precondition，让 LLM 看到"基础设施错误"而不是业务结果；
     *   - `ensureOpen` 幂等且 O(1) 短路，对热路径无成本；只有首次或某些
     *     异常退出后再调用时才触发 open。
     */
    private async resolvePrjDBOrThrow(): Promise<PrjDB> {
        const prj = acquireProjectWithNull();
        if (!prj) {
            throw new Error(
                '[SwiplManager] 无法获取当前项目上下文（runner TLS 与全局 current project 均为空），' +
                '无法访问 Prolog 真相源（PrjDB）。',
            );
        }

        const prjDB = PrjDB.ensure(prj);
        await prjDB.ensureOpen();
        return prjDB;
    }

    private createInstance(
        key: string,
        basePath: string,
        instanceId: string,
        prjDB: PrjDB,
    ): ManagedSwiplInstance {
        let ref: WeakRef<ManagedSwiplInstance> | null = null;

        // worker 侧的实例 key：`${逻辑 key}#${uuid}`。
        //
        // 加 UUID 的目的：同一逻辑 instance 被 destroy 后重建时，worker 侧
        // 拿到的是一个全新槽位（不会误命中尚未释放的旧 SWIPL 状态）。
        // 代价是这个 key 必须被释放，否则就是泄漏 —— 见 finalizer 注释。
        const workerKey = `${key}#${randomUUID()}`;

        const instance = createSwiplInstance({
            basePath,
            instanceId,
            key,
            workerKey,
            workerClient: this.workerClient,
            store: new PrologStore(prjDB, instanceId),
            closeGraceMs: this.closeGraceMs,
            onDestroyed: destroyed => {
                this.finalizer.unregister(destroyed);

                if (ref && this.instanceRefs.get(key) === ref) {
                    this.instanceRefs.delete(key);
                }
            },
        });

        ref = new WeakRef(instance);
        this.instanceRefs.set(key, ref);
        this.finalizer.register(instance, { key, workerKey, ref }, instance);
        return instance;
    }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

// key 的构造统一走 `makePrologInstanceKey`（见 paths.ts）。
// 原实现在此处私有实现 `${basePath}::${instanceId}`，与 instance.type
// 依赖同一口径但各自为政，且 `::` 分隔会在 basePath/instanceId 含 ":" 时
// 产生歧义（不同 (basePath, instanceId) → 相同 key → 共享虚构 instance）。
// 现在与 instance 侧共享同一份无歧义编码，保证：
//   - 不同 instance → 不同 key/type；
//   - 相同 instance 二次加载 → 相同 key/type。
// （两处都是纯函数，不依赖随机数 / 时间戳。）
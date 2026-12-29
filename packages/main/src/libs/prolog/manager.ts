// packages/main/src/libs/prolog/manager.ts
import { getRunnerContextWithNull } from '$libs/project/controllers/tls.js';
import { randomUUID } from 'node:crypto';
import type { SwiplInstance, SwiplService } from './api.js';
import {
    createSwiplInstance,
    type ManagedSwiplInstance,
} from './instance.js';
import { makePrologFileKey } from './paths.js';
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

/**
 * SWI-Prolog 服务管理器。
 *
 * 实例身份就是 .pl 文件路径：实例 = 「某个 .pl 文件 + 一个 worker 槽位」。
 * 主文件与其静态引用的文件由 LLM 维护，实例在每次操作前自行读取同步
 * （引用集由 master 对主文件文本扫描推导，见 instance.ts）；另有会话级
 * 动态子句层（assertClauses / retractClauses），重载时被清空。
 *
 * basePath（项目根）由工具层在 ensureSwipl 时传入，随实例创建一次性下发
 * 到 worker 做 NODEFS 挂载；文件身份固定属于一个项目，不存在运行期变更。
 */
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
     * `instanceRefs` 只持有 WeakRef，强引用来自 session services 容器；
     * 若实例在没有容器语境下被创建、或容器拒绝覆盖旧槽位，弱引用被回收后
     * destroyNow 永不执行，worker 侧 SWIPL wasm（key=workerKey，含 UUID）
     * 会永久驻留。heldValue 只放纯字符串 + WeakRef，避免阻止 GC。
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
                void this.workerClient
                    .releaseInstance(workerKey)
                    .catch(() => {
                        /* best-effort */
                    });
            },
        );
    }

    async ensureSwipl(
        filePath: string,
        basePath?: string | null,
    ): Promise<SwiplInstance> {
        this.assertNotDisposed();

        const key = makePrologFileKey(filePath);
        const projectRoot = basePath ?? null;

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
            instance = this.createInstance(key, filePath, projectRoot);
        }

        if (!instance.tryRevive()) {
            if (this.instanceRefs.get(key)?.deref() === instance) {
                this.instanceRefs.delete(key);
            }
            instance = this.createInstance(key, filePath, projectRoot);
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

        // 主动向当前 runner 的 services 容器注册自己，否则容器关闭时不会
        // 收到 close() 通知，实例永远进不了销毁缓冲。
        instance.registerToSession(services);
        return instance;
    }

    async releaseSwipl(filePath: string): Promise<void> {
        const key = makePrologFileKey(filePath);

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
            instances.map((inst) => inst.destroyNow()),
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

    private createInstance(
        key: string,
        filePath: string,
        basePath: string | null,
    ): ManagedSwiplInstance {
        let ref: WeakRef<ManagedSwiplInstance> | null = null;

        // worker 侧的实例 key：`${文件 key}#${uuid}`。
        // 加 UUID 使同一文件对应的实例被 destroy 后重建时得到全新 worker 槽位。
        const workerKey = `${key}#${randomUUID()}`;

        const instance = createSwiplInstance({
            filePath,
            basePath,
            workerKey,
            workerClient: this.workerClient,
            closeGraceMs: this.closeGraceMs,
            onDestroyed: (destroyed) => {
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
import { getRunnerContextWithNull } from '$libs/project/controllers/tls.js';
import { randomUUID } from 'node:crypto';
import type { SwiplInstance, SwiplService } from './api.js';
import {
    createSwiplInstance,
    type ManagedSwiplInstance,
} from './instance.js';
import {
    SwiplWorkerClient,
    type SwiplWorkerTransport,
} from './worker-client.js';

/**
 * SwiplManager 构造选项。
 */
export interface SwiplManagerOptions {
    /**
     * 自定义 swipl worker 脚本路径解析器。
     *
     * 默认：`path.join(__dirname, 'swipl.worker.js')`。
     */
    readonly resolveWorkerScript?: () => string;

    /**
     * 主进程侧对 worker RPC 的默认超时（毫秒）；0 表示不超时。
     * 默认 60000（60s）。
     */
    readonly rpcTimeoutMs?: number;

    /**
     * 会话服务 `close()` 之后保留实例的缓冲时间（毫秒）。
     * 默认 5 分钟。
     */
    readonly closeGraceMs?: number;
}

const DEFAULT_CLOSE_GRACE_MS = 5 * 60_000;

/**
 * Prolog 服务编排器。
 *
 * 职责边界：
 *  - 按 `(basePath, instanceId)` 维护弱引用实例注册表；
 *  - 负责实例的创建、复用、会话注册协调、显式释放与整体 shutdown；
 *  - **不**承担 worker 线程管理（在 `worker-client.ts`）；
 *  - **不**承担单项目 clause / 生命周期细节（在 `instance.ts`）。
 */
export class SwiplManager implements SwiplService {
    private readonly workerClient: SwiplWorkerTransport;
    private readonly closeGraceMs: number;

    /**
     * 以 `basePath::instanceId` 为键的弱引用注册表。
     *
     * 说明：`WeakMap` 不支持字符串键，因此这里使用
     * `Map<string, WeakRef<ManagedSwiplInstance>>`：
     *  - 键是稳定的业务身份字符串；
     *  - 值不强持有实例，实例销毁时由实例回调自行删除；
     *  - `FinalizationRegistry` 兜底清理异常 GC 的残留 WeakRef。
     */
    private readonly instanceRefs = new Map<string, WeakRef<ManagedSwiplInstance>>();
    private readonly finalizer = new FinalizationRegistry<{
        readonly key: string;
        readonly ref: WeakRef<ManagedSwiplInstance>;
    }>(({ key, ref }) => {
        if (this.instanceRefs.get(key) === ref) {
            this.instanceRefs.delete(key);
        }
    });

    private disposed = false;

    constructor(options: SwiplManagerOptions = {}) {
        this.closeGraceMs = Math.max(0, options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS);
        this.workerClient = new SwiplWorkerClient(
            options.resolveWorkerScript,
            options.rpcTimeoutMs,
        );
    }

    async ensureSwipl(basePath: string, instanceId?: string): Promise<SwiplInstance> {
        this.assertNotDisposed();

        const id = instanceId ?? 'default';
        const key = makeInstanceKey(basePath, id);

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
            instance = this.createInstance(key, basePath, id);
        }

        if (!instance.tryRevive()) {
            // 理论上不会发生；若发生则说明实例刚开始销毁，重建即可。
            if (this.instanceRefs.get(key)?.deref() === instance) {
                this.instanceRefs.delete(key);
            }
            instance = this.createInstance(key, basePath, id);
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

        instance.registerToSession(services);
        return instance;
    }

    async releaseSwipl(basePath: string, instanceId?: string): Promise<void> {
        const id = instanceId ?? 'default';
        const key = makeInstanceKey(basePath, id);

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
        await Promise.allSettled(instances.map(inst => inst.destroyNow()));
    }

    // --------------------------------------------------------------------------

    private assertNotDisposed(): void {
        if (this.disposed) {
            throw new Error('[SwiplManager] 服务已 shutdown，无法继续调用');
        }
    }

    private createInstance(
        key: string,
        basePath: string,
        instanceId: string,
    ): ManagedSwiplInstance {
        let ref: WeakRef<ManagedSwiplInstance> | null = null;

        const instance = createSwiplInstance({
            basePath,
            instanceId,
            key,
            workerKey: `${key}#${randomUUID()}`,
            workerClient: this.workerClient,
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
        this.finalizer.register(instance, { key, ref }, instance);
        return instance;
    }
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function makeInstanceKey(basePath: string, instanceId: string): string {
    return `${basePath}::${instanceId}`;
}
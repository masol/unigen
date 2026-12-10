import Logger from 'electron-log/main.js';
import { pMapSettled } from 'p-map';

import { configService } from '$libs/store/index.js';
import { ISessionService, ISessionServices } from '$types/blueprint/services.js';

/**
 * 会话级服务容器。
 *
 * 职责：
 * - 根据 RunnerContext 中的参数决定创建哪些长连接服务（当前仅 VFS）；
 * - 在 RunnerContext 生命周期内提供类型化访问；
 * - 在会话结束时统一关闭（幂等）。
 *
 * 注意：`create` 是在 RunnerContext 构造期同步执行的，
 * 不要在这里执行耗时 I/O；需要异步初始化的服务请自行在首次使用时懒初始化。
 */
export class SessionServices implements ISessionServices {
    #services = new Map<string, ISessionService>();
    #closed = false;

    register(service: ISessionService): boolean {
        if (!service.type) {
            Logger.warn('[SessionServices] service.type is empty.');
            return false
        }
        if (this.#services.has(service.type)) {
            Logger.warn(`[SessionServices] duplicated service type: ${service.type}`);
            return false;
        }
        this.#services.set(service.type, service);
        return true;
    }

    has(type: string): boolean {
        return this.#services.has(type);
    }

    get<T extends ISessionService = ISessionService>(type: string): T | null {
        return (this.#services.get(type) as T | undefined) ?? null;
    }

    /**
     * 幂等关闭。使用 Promise.allSettled 保证单个服务失败不影响其他服务释放，
     * 失败原因通过 electron-log 记录，避免静默吞错。
     */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;

        const services = [...this.#services.values()];
        this.#services.clear();

        const results = await pMapSettled(
            services,
            (s) => (s.close ? s.close() : Promise.resolve()),
            { concurrency: configService().get("concurrency") }
        );

        for (const r of results) {
            if (r.status === 'rejected') {
                Logger.error('[SessionServices] service close failed:', r.reason);
            }
        }
    }
}
// packages/main/src/libs/searchsrv/index-status.ts
import { broadcast } from "$libs/utils/rpcevt.js";
import { IndexActivity, IndexStatusSnapshot } from "$types/shared/api/searchsrv.js";

const SERVICE_KEY = Symbol.for("unigen.singleton.indexStatusService");

const RPC_EVENT_NAME = "search:index-status";

function cloneActivity(a: IndexActivity): IndexActivity {
    return { ...a };
}

/**
 * 全局索引状态服务。
 *
 * 设计要点：
 * - 只有 `setStatus` / `getStatus` 两个公开方法；
 * - 内部以 `Map<id, activity>` 承载，允许并发任务各自结束自己的活动，
 *   互不覆盖（例如同时重建 Skill 与 KB）；
 * - 每次变更都会广播完整快照，客户端只需整体替换本地状态；
 * - 通过 `Symbol.for` + `globalThis` 持有单例，避免多入口 / 多 chunk
 *   加载时各自持有一份实例。
 */
export class IndexStatusService {
    static get instance(): IndexStatusService {
        return getIndexStatusService();
    }

    #activities = new Map<string, IndexActivity>();
    #updatedAt = Date.now();

    /**
     * 设置或清除一个索引活动。
     *
     * - `activity` 非空：新增 / 更新该 id 的活动；
     * - `activity === null`：移除该 id 的活动（该任务结束）；
     * - 每次调用都会广播最新快照到 renderer。
     *
     * id 建议使用稳定字符串（如 `"skill-sync"`、`"kb-sync:my-kb"`），
     * 便于并发任务各自结束自己的活动，互不影响。
     */
    setStatus(id: string, activity: IndexActivity | null): void {
        const key = id.trim();
        if (!key) return;

        if (activity) {
            this.#activities.set(key, cloneActivity(activity));
        } else {
            this.#activities.delete(key);
        }

        this.#updatedAt = Date.now();
        this.#publish();
    }

    /**
     * 获取当前索引状态快照。
     *
     * 返回浅拷贝：调用方修改返回的数组或对象不会影响内部状态。
     * 客户端首次订阅前可主动调用以补拉当前状态。
     */
    getStatus(): IndexStatusSnapshot {
        return {
            activities: Array.from(this.#activities.values(), cloneActivity),
            updatedAt: this.#updatedAt,
        };
    }

    #publish(): void {
        broadcast({
            name: RPC_EVENT_NAME,
            srcId: -1,
            payload: this.getStatus(),
        });
    }
}

export function getIndexStatusService(): IndexStatusService {
    const g = globalThis as unknown as Record<
        symbol,
        IndexStatusService | undefined
    >;

    return (g[SERVICE_KEY] ??= new IndexStatusService());
}

/**
 * 便捷读取：返回当前快照，供 RPC handler 使用。
 *
 * 建议在 RPC 层注册为 `search.getIndexStatus`，供客户端首帧补拉。
 */
export function getIndexStatus(): IndexStatusSnapshot {
    return getIndexStatusService().getStatus();
}

/**
 * 在活动期间自动设置 / 清除状态的辅助函数。
 *
 * 用法：
 * ```ts
 * await withIndexActivity(
 *     "skill-sync",
 *     { phase: "rebuilding", message: "正在重建 Skill 索引" },
 *     async () => {
 *         // 重建逻辑
 *     },
 * );
 * ```
 *
 * 无论 `fn` 成功或抛错，结束后都会清除该 id 的活动。
 */
export async function withIndexActivity<T>(
    id: string,
    activity: IndexActivity,
    fn: () => Promise<T>,
): Promise<T> {
    const svc = getIndexStatusService();
    svc.setStatus(id, activity);
    try {
        return await fn();
    } finally {
        svc.setStatus(id, null);
    }
}
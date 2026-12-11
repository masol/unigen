import { evtbus } from "$libs/utils/evtbus.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import {
    type EmbeddingFailure,
    type EmbeddingState,
    type EmbeddingStatus,
    type EmbedSwitchPayload,
} from "./embedding/embedding-manager.js";
import { GlobalSearchDB } from "./global-search-db.js";

const GLOBAL_EMBEDDING_SERVICE_KEY = Symbol.for(
    "unigen.singleton.globalEmbeddingService",
);

export class GlobalEmbeddingService {
    static get instance(): GlobalEmbeddingService {
        return getGlobalEmbeddingService();
    }

    #refreshing: Promise<void> | null = null;

    /**
     * 是否正在重建 Embedding 索引。
     *
     * 等价于 `GlobalSearchDB.rebuilding`：
     *   - true 期间：`onEmbeddingChanged → reindexAll` 正在进行；
     *   - 期间所有表的向量会被整体重算，语义检索结果可能不完整。
     *
     * **与 `IndexStatusService` 的区别**：
     *   - 本属性是同步快照，零成本，直接反映重建状态；
     *   - `IndexStatusService` 的广播还需经过 renderer 序列化，
     *     且 `IndexActivity` 结构里 **没有 id 字段**（id 是 Map 的 key），
     *     无法仅从快照区分"这是 embedding 重建"还是"这只是某表 optimize"。
     *
     * 因此"是否正在重建 embedding 索引"的问题，请使用本方法或 `switching`。
     */
    get switching(): boolean {
        return GlobalSearchDB.instance.rebuilding;
    }

    /**
     * 语义化别名，等价于 `switching`。
     *
     * 供业务侧在 UI / 轮询逻辑中直接调用，读起来就是"当前问题本身"：
     * ```ts
     * if (getGlobalEmbeddingService().isRebuildingEmbedding()) {
     *     // 展示进度，或等它变 false
     * }
     * ```
     */
    isRebuildingEmbedding(): boolean {
        return this.switching;
    }

    get state(): EmbeddingState | null {
        return GlobalSearchDB.instance.embeddingState;
    }

    /** disabled / ready / degraded */
    get status(): EmbeddingStatus {
        return GlobalSearchDB.instance.embeddingStatus;
    }

    /** 是否因加载/调用失败而临时禁用了 Embedding */
    get degraded(): boolean {
        return GlobalSearchDB.instance.embeddingDegraded;
    }

    get failure(): EmbeddingFailure | null {
        return GlobalSearchDB.instance.embeddingFailure;
    }

    async open(): Promise<void> {
        const db = GlobalSearchDB.instance;
        await db.open();

        const state = db.embeddingState;
        if (state) {
            // 就绪即广播：即便 modelKey 为空串也照发，订阅方按需自行过滤。
            // "漏发"会让等待方卡到超时，代价远高于"多发"。
            evtbus.emit("embedding:ready", { model: state.modelKey });
            await this.#notifyProjects(null, state);
        } else if (db.embeddingDegraded) {
            Logger.warn(
                "[Search] Embedding 已临时禁用，检索退化为全文检索。",
                db.embeddingFailure,
            );
        }
    }

    /**
     * 显式刷新入口。
     *
     * 客户端契约：先通过配置接口写入 embed_model，再调用本方法。
     * 同一时刻的并发刷新会合并为同一次刷新；本次刷新结束后才返回。
     */
    async refresh(): Promise<void> {
        if (!this.#refreshing) {
            this.#refreshing = this.#refreshInternal().finally(() => {
                this.#refreshing = null;
            });
        }

        await this.#refreshing;
    }

    async #refreshInternal(): Promise<void> {
        const db = GlobalSearchDB.instance;
        const previous = db.embeddingState;

        await db.refreshEmbedding();

        const state = db.embeddingState;
        if (state) {
            // 就绪即广播：即便 modelKey 为空串也照发，订阅方按需自行过滤。
            evtbus.emit("embedding:ready", { model: state.modelKey });
            await this.#notifyProjects(previous, state);
            return;
        }

        if (db.embeddingDegraded) {
            const message =
                db.embeddingFailure?.message ??
                "Embedding 加载失败，已临时禁用。";

            Logger.warn(
                "[Search] Embedding 加载失败，已临时禁用，检索退化为全文检索。",
                db.embeddingFailure,
            );

            // 从可用/失败态变为不可用时需要通知项目级检索库。
            await this.#notifyProjects(previous, null);

            throw new Error(`[Search] ${message}`);
        }

        Logger.warn(
            "[Search] 当前未配置 embed_model，向量检索不可用；FTS 仍可工作。",
        );

        if (previous) {
            await this.#notifyProjects(previous, null);
        }
    }

    async #notifyProjects(
        previous: EmbeddingState | null,
        current: EmbeddingState | null,
    ): Promise<void> {
        const payload: EmbedSwitchPayload = { previous, current };
        await appLife.onEmbedSwitch.promise(payload);
    }
}

export function getGlobalEmbeddingService(): GlobalEmbeddingService {
    const g = globalThis as unknown as Record<
        symbol,
        GlobalEmbeddingService | undefined
    >;

    return (g[GLOBAL_EMBEDDING_SERVICE_KEY] ??=
        new GlobalEmbeddingService());
}
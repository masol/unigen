// fetchModels.ts
import { api } from "$lib/utils/api";
import type { ModelOption } from "$lib/utils/model/types";
import Logger from "electron-log/renderer.js";
import pMemoize, { pMemoizeClear } from 'p-memoize';

// 最后一次有效调用后，延迟多久清空全部缓存。
const CACHE_CLEAR_DELAY_MS = 5 * 60 * 1000;

async function fetchImpl(baseURL: string, apiKey: string): Promise<ModelOption[]> {
    const result = await api().system.listmodel({ baseURL, apiKey });
    // Logger.log("result=", result);
    return result as ModelOption[];
}

// 不传 cache，使用 p-memoize 默认的 Map。
// 单条缓存没有 TTL，过期完全由下面的全局 timer 负责。
const memoizedFetch = pMemoize(fetchImpl, {
    // 用 JSON 序列化避免 `${baseURL},${apiKey}` 在参数含逗号时发生 key 冲突。
    cacheKey: ([baseURL, apiKey]) => JSON.stringify([baseURL, apiKey]),
    // shouldCache: (result) => { } // 默认就是“失败不缓存”的
});

let cacheClearTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleCacheClear(): void {
    if (cacheClearTimer !== undefined) {
        clearTimeout(cacheClearTimer);
    }

    cacheClearTimer = setTimeout(() => {
        cacheClearTimer = undefined;

        try {
            pMemoizeClear(memoizedFetch);
        } catch (error) {
            Logger.error("[fetchAvailableModels] 清空缓存失败:", error);
        }
    }, CACHE_CLEAR_DELAY_MS);
}

/**
 * 拉取「可选模型列表」。
 *
 * 本函数不会向外抛异常：任何失败都会被内部拦截，记录日志后返回空数组。
 *
 * 约定：
 *  - 成功：resolve 一个 ModelOption 数组（可为空数组）
 *  - 失败：resolve 空数组（不再 throw）
 *
 * TODO: 在此调用真实接口（例如 GET {baseUrl}/models，携带 apiKey），
 * 将返回结果映射为 ModelOption[]（适配 Command 组件）。
 */
export async function fetchAvailableModels(
    ctx: { baseUrl?: string; apiKey?: string },
): Promise<ModelOption[]> {
    try {
        if (!ctx?.baseUrl) {
            throw new Error("试图获取模型，但是未给出baseUrl。");
        }

        // 每次有效调用都刷新“最后一次调用后 5 分钟清空全部缓存”的计时器。
        scheduleCacheClear();

        return await memoizedFetch(ctx.baseUrl, ctx.apiKey ?? "");
    } catch (error) {
        // 统一兜底：记录日志，返回空数组，绝不向外抛。
        Logger.error("[fetchAvailableModels] 获取模型失败:", error, {
            baseUrl: ctx?.baseUrl,
        });
        return [];
    }
}
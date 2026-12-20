// packages/main/src/libs/utils/requirement/embedding.ts

import { getGlobalEmbeddingService } from "$libs/searchsrv/global-embedding-service.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import { SIMPLE_SPECS } from "./constants.js";
import { checkSimple, ensureSimple } from "./simple.js";
import type { CheckResult, EnsureOptions, EnsureResult } from "./types.js";

const spec = SIMPLE_SPECS.embedding;

/** 检查嵌入模型是否已配置且可用。 */
export function checkEmbedding(): CheckResult {
    return checkSimple(spec);
}

/**
 * 自动配置/启用嵌入模型；落盘成功后显式调用 `refresh()` 等待索引重建结束。
 *
 * 为什么不做 in-flight：
 *   - `ensureSimple` 已按 `SimpleAction` 合并并发调用（`simpleEnsureInFlight` 是
 *     Map，不是“let x = null 再赋值”的有状态模式，不影响 tree-shaking）；
 *   - `getGlobalEmbeddingService().refresh()` 内部已通过 `#refreshing` 字段合并并
 *     发刷新，无需在此重复。
 *
 * 因此本函数只负责：把 `ensureSimple` 的结果原样返回，并在 `ok: true`
 * 时等待 `refresh()` 完成（`refresh()` 会阻塞至重建结束，含 `embedding:ready`
 * 广播；这里不额外监听事件）。
 */
export async function ensureEmbedding(
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    const result = await ensureSimple(spec, opts);
    if (result.ok) {
        try {
            await getGlobalEmbeddingService().refresh();
        } catch (e) {
            // config 已落盘，refresh 失败不撤销；下次调用或事件驱动会重新触发。
            Logger.warn(
                `[requirement/ensure] 嵌入索引刷新失败：${getErrorMessage(e)}`,
            );
        }
    }
    return result;
}
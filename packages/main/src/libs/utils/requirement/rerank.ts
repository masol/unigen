// packages/main/src/libs/utils/requirement/rerank.ts

import { getGlobalRerankService } from "$libs/searchsrv/global-rerank-service.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import { SIMPLE_SPECS } from "./constants.js";
import { checkSimple, ensureSimple } from "./simple.js";
import type { CheckResult, EnsureOptions, EnsureResult } from "./types.js";

const spec = SIMPLE_SPECS.rerank;

/** 检查重排模型是否已配置且可用。 */
export function checkRerank(): CheckResult {
    return checkSimple(spec);
}

/**
 * 自动配置/启用重排模型；落盘成功后显式调用 `refresh()` 刷新 op 缓存。
 *
 * `refresh()` 内部已做并发合并（`#refreshing` 字段），直接调用即可。
 * 重排刷新无长时任务，`await` 返回即视为就绪。
 */
export async function ensureRerank(
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    const result = await ensureSimple(spec, opts);
    if (result.ok) {
        try {
            await getGlobalRerankService().refresh();
        } catch (e) {
            Logger.warn(
                `[requirement/ensure] 重排缓存刷新失败：${getErrorMessage(e)}`,
            );
        }
    }
    return result;
}
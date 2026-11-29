// packages/main/src/libs/blueprint/capability/local/context/storage.ts

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import Logger from "electron-log/main.js";
import type { JsonValue } from "../type.js";

/**
 * 读取单个 `storage` 变量:
 *   1. PrjDB 存储命中 → 返回该值;
 *   2. 否则 `setDefault` 中存在 → 返回默认值;
 *   3. 否则若显式传入 fallback → 返回 fallback;
 *   4. 均未命中 → 返回空串(与原 `loadStorageVars` 语义一致)。
 *
 * 实现说明:
 *   底层全部为 PrjDB 的同步读取,不存在真正的异步操作。早期版本把返回值
 *   包成 Promise 供 Handlebars 异步 helper 使用；这会在某些 Handlebars
 *   版本/配置下把 Promise 字符串化为 "[object Promise]" 并落入 LLM 输入。
 *   改为同步后,storage helper 可在同步渲染通道内直接返回字符串/JSON。
 *
 * 参数 key 应为 bare key(不带前缀)。helper 层不做前缀剥离,
 * 与 `setDefault` 里 key 的书写保持一致,避免两种键混用。
 */
export function loadStorageValue(
    key: string,
    ctx: IRunnerContext,
    defaults: Record<string, JsonValue>,
    fallback?: JsonValue,
): JsonValue {
    const prjdb = PrjDB.ensure(ctx.prj);

    const stored = prjdb.get(key);
    if (stored !== null && stored !== undefined) {
        return stored as JsonValue;
    }
    if (key in defaults) {
        return defaults[key];
    }
    if (fallback !== undefined) {
        return fallback;
    }

    Logger.debug(
        `[PAC] storage "${key}" 未在存储中,且无 setDefault / fallback,渲染为空串`,
    );
    return "";
}
// packages/main/src/libs/utils/requirement/rerank.ts

import { SIMPLE_SPECS } from "./constants.js";
import { checkSimple, ensureSimple } from "./simple.js";
import type { CheckResult, EnsureOptions, EnsureResult } from "./types.js";

const spec = SIMPLE_SPECS.rerank;

/** 检查重排模型是否已配置且可用。 */
export function checkRerank(): CheckResult {
    return checkSimple(spec);
}

/** 自动配置/启用重排模型；写入后立即复查。 */
export function ensureRerank(opts: EnsureOptions = {}): Promise<EnsureResult> {
    return ensureSimple(spec, opts);
}
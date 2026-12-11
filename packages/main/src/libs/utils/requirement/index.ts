// packages/main/src/libs/utils/requirement/index.ts
//
// 依赖检查与自动补齐的公共 API。
//
// 设计边界（相对旧版）：
//   - check 与 ensure 成对出现：checkXxx 只读、同步；ensureXxx 有副作用、异步；
//   - “设置完即视为可用”：写入配置后立刻重新 check，不再等待
//     `embedding:ready` / `rerank:ready` / `cfg:applied` 事件。

export type {
    CheckFailure,
    CheckFailureReason,
    CheckResult,
    EnsureFailureReason,
    EnsureOptions,
    EnsureResult
} from "./types.js";

export { checkEmbedding, ensureEmbedding } from "./embedding.js";
export { collectEnsureFailures, ensureSearch } from './helper.js';
export { checkModel, ensureModel } from "./model.js";
export { checkRerank, ensureRerank } from "./rerank.js";


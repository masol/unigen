// packages/main/src/libs/coderuntime/index.ts
//
// 主入口聚合。
//
// 本次重构后：
//   - 管理器单例、`CodeRuntimeManager` 类型、`ReadyRuntime` 等**公开 API**
//     不变；
//   - 不再导出 `ENGINE_CLASSES` 之类"构造 class"的入口（toolspec 化）。

export { codeRuntimeManager } from "./manager/index.js";
export type {
    CodeRuntimeInitOptions,
    CodeRuntimeManager
} from "./manager/index.js";
export type {
    EngineRuntimeHandler,
    PostExtractContext,
    ReadyRuntime,
    ReadyRuntimeExecutables
} from "./types.js";


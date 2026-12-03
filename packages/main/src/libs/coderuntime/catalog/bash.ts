// packages/main/src/libs/coderuntime/catalog/bash.ts
//
// Bash 引擎的工具清单。
//
// 新增 / 移除 Bash 工具**只需改本文件**，`manager.ts` 无需变动。
//
// Bash 工具的描述依赖平台与包管理器探测结果，因此不能使用静态
// `bashRunTool.description`。这里在加载工具后按当前平台生成描述并覆盖，
// 让 Agent 在首次调用前就明确“这是哪个 shell、用哪个包管理器”。

import { detectPackageManager } from "../engines/bash.js";
import type {
    AnyToolDefinition,
    EngineToolLoader,
} from "./types.js";

export const bashTools: EngineToolLoader = async () => {
    const mod = await import("../tools/bash.js");
    const packageManager = await detectPackageManager();
    const description = mod.buildBashDescription({
        platform: process.platform,
        packageManager,
    });
    return [
        {
            ...mod.bashRunTool,
            description,
        } as AnyToolDefinition,
    ];
};
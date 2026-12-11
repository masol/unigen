// packages/main/src/libs/utils/requirement/constants.ts

import type { PermissionLevel } from "$libs/tooldb/tools/permit-util.js";
import { ModelTags } from "$types/shared/model.js";
import type { SimpleAction, SimpleSpec } from "./types.js";

/** 写配置所需的最低权限等级。 */
export const REQUIRED_PERMISSION: PermissionLevel = "config";

/** embedding / rerank 的规格表。 */
export const SIMPLE_SPECS: Record<SimpleAction, SimpleSpec> = {
    embedding: {
        action: "embedding",
        tag: ModelTags.Embedding,
        configKey: "embed_model",
        label: "嵌入模型",
    },
    rerank: {
        action: "rerank",
        tag: ModelTags.Rerank,
        configKey: "rerank_model",
        label: "重排模型",
    },
};
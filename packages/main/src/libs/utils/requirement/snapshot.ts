// packages/main/src/libs/utils/requirement/snapshot.ts
//
// configService 的只读快照。把“读哪些字段”收敛到一处：
// 将来 AppConfig 结构变化时只需改这里，调用方无需到处写兜底。

import { configService } from "$libs/store/index.js";
import type { Provider } from "$types/shared/model.js";
import type { SimpleAction } from "./types.js";

export interface ConfigSnapshot {
    embedModel: string;
    rerankModel: string;
    providers: readonly Provider[];
}

export function snapshotConfig(): ConfigSnapshot {
    const svc = configService();
    return {
        embedModel: (svc.get("embed_model") ?? "").trim(),
        rerankModel: (svc.get("rerank_model") ?? "").trim(),
        providers: svc.get("models") ?? [],
    };
}

/** 从快照中读取某个简单能力当前配置的模型名。 */
export function readSimpleModel(snap: ConfigSnapshot, action: SimpleAction): string {
    return action === "embedding" ? snap.embedModel : snap.rerankModel;
}
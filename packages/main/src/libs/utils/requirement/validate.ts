// packages/main/src/libs/utils/requirement/validate.ts
//
// 候选有效性测试：写入配置前先真正调用一次模型工厂。
// 测试失败只记录日志并返回 false，由调用方尝试下一个候选。
//
// 注意：`EmbedingOp.embed(value, type, opts?)` 需要显式 type；
// 这里用 `"query"` 作为探针，最贴近语义检索时的实际调用路径。

import { createEmbeding } from "$libs/model/factory/embed.js";
import { createRerank } from "$libs/model/factory/rerank/index.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import type { SimpleCandidate, SimpleSpec } from "./types.js";

const PROBE_TEXT = "ping";
const PROBE_DOCUMENTS = ["ping"];

export async function validateEmbeddingCandidate(
    candidate: SimpleCandidate,
): Promise<boolean> {
    try {
        const model = await createEmbeding(candidate.modelId, candidate.provider);
        await model.embed(PROBE_TEXT, "query");
        return true;
    } catch (error) {
        Logger.warn(
            `[requirement/ensure] 嵌入模型「${candidate.modelId}」有效性测试失败，跳过该候选：${getErrorMessage(error)}`,
        );
        return false;
    }
}

export async function validateRerankCandidate(
    candidate: SimpleCandidate,
): Promise<boolean> {
    try {
        const model = await createRerank(candidate.modelId, candidate.provider);
        await model.rerank(PROBE_TEXT, PROBE_DOCUMENTS, { topN: 1 });
        return true;
    } catch (error) {
        Logger.warn(
            `[requirement/ensure] 重排模型「${candidate.modelId}」有效性测试失败，跳过该候选：${getErrorMessage(error)}`,
        );
        return false;
    }
}

export async function validateSimpleCandidate(
    spec: SimpleSpec,
    candidate: SimpleCandidate,
): Promise<boolean> {
    switch (spec.action) {
        case "embedding":
            return validateEmbeddingCandidate(candidate);
        case "rerank":
            return validateRerankCandidate(candidate);
    }
}
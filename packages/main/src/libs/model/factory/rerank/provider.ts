// provider.ts
import { type Provider } from '$types/index.js';
import { ProviderProtocol } from "$types/shared/model.js";
import { createDashScopeRerankModel } from './dashscope-rerank-model.js';


import { throwPrecondition } from '$libs/utils/err.js';
import type { ProviderV4, RerankingModelV4 } from '@ai-sdk/provider';
import { rerank } from 'ai';
import { createProvider } from '../provider.js';
import type {
    RerankImpl,
    RerankOptions,
    RerankResultLike
} from '../type.js';


function getAiRerank(rerankModel: RerankingModelV4): RerankImpl {
    return {
        rerank: async (
            query: string,
            documents: string[],
            opts?: RerankOptions,
        ): Promise<RerankResultLike> => {
            const result = await rerank({
                model: rerankModel,
                query,
                documents,
                topN: opts?.topN,
            });

            // AI SDK v7 的 RerankResult 没有 warnings 字段，
            // 因此这里只取 ranking 和 rerankedDocuments。
            return {
                ranking: result.ranking.map((item) => ({
                    originalIndex: item.originalIndex,
                    score: item.score,
                    document:
                        typeof item.document === 'string'
                            ? item.document
                            : JSON.stringify(item.document),
                })),
                rerankedDocuments: result.rerankedDocuments.map((doc) =>
                    typeof doc === 'string' ? doc : JSON.stringify(doc),
                ),
            };
        },
    };
}


export function createRerankImpl(modelId: string, provider: Provider): RerankImpl {
    const protocol = provider.protocol || ProviderProtocol.OpenAI;

    if (protocol === ProviderProtocol.alibaba) {
        return getAiRerank(createDashScopeRerankModel(modelId, provider));
    }

    const pvInst = createProvider(provider) as ProviderV4;

    if (typeof pvInst.rerankingModel !== 'function') {
        throwPrecondition(
            `Provider ${provider.id} (${provider.protocol ?? 'unknown'}) 不支持 rerank 能力。`,
        );
    }

    return getAiRerank(pvInst.rerankingModel(modelId));
}
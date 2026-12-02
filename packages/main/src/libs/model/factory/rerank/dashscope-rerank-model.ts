// dashscope-rerank-model.ts
import { Provider } from '$types/shared/model.js';
import type {
    RerankingModelV4,
    RerankingModelV4CallOptions,
    RerankingModelV4Result,
} from '@ai-sdk/provider';

function normalizeDocuments(documents: RerankingModelV4CallOptions['documents']): string[] {
    if (documents.type === 'text') {
        return documents.values;
    }
    return documents.values.map((doc) => JSON.stringify(doc));
}

type RerankEndpointKind = 'openai-compatible' | 'native';

interface ResolvedEndpoint {
    endpoint: string;
    kind: RerankEndpointKind;
}

/**
 * 将用户配置的 baseUrl 规范化为 rerank 的实际端点。
 *
 * 兼容以下常见形态：
 * 1. https://dashscope.aliyuncs.com
 * 2. https://dashscope.aliyuncs.com/compatible-api/v1
 * 3. https://dashscope.aliyuncs.com/compatible-api/v1/reranks
 * 4. https://dashscope.aliyuncs.com/compatible-mode/v1   ← embeddings 的兼容路径，会被纠正
 * 5. https://{WorkspaceId}.{region}.maas.aliyuncs.com
 * 6. https://{WorkspaceId}.{region}.maas.aliyuncs.com/api/v1
 * 7. https://{WorkspaceId}.{region}.maas.aliyuncs.com/api/v1/services/rerank/text-rerank/text-rerank
 */
function resolveRerankEndpoint(baseUrl: string): ResolvedEndpoint {
    let normalized = baseUrl.replace(/\/+$/, '');

    // 0. 已是完整端点，直接使用
    if (/\/compatible-api\/v1\/reranks$/.test(normalized)) {
        return { endpoint: normalized, kind: 'openai-compatible' };
    }
    if (/\/api\/v1\/services\/rerank\/text-rerank\/text-rerank$/.test(normalized)) {
        return { endpoint: normalized, kind: 'native' };
    }

    // 1. 纠正 compatible-mode → compatible-api（rerank 不使用 compatible-mode）
    if (/\/compatible-mode\/v1$/.test(normalized)) {
        normalized = normalized.replace(/\/compatible-mode\/v1$/, '/compatible-api/v1');
    }

    // 2. 已包含 compatible-api/v1，补 /reranks
    if (/\/compatible-api\/v1$/.test(normalized)) {
        return { endpoint: `${normalized}/reranks`, kind: 'openai-compatible' };
    }

    // 3. 已包含 api/v1（原生 DashScope SDK base_http_api_url 形态）
    if (/\/api\/v1$/.test(normalized)) {
        return {
            endpoint: `${normalized}/services/rerank/text-rerank/text-rerank`,
            kind: 'native',
        };
    }

    // 4. 默认：只给了域名，走 OpenAI 兼容端点
    return {
        endpoint: `${normalized}/compatible-api/v1/reranks`,
        kind: 'openai-compatible',
    };
}

/** 兼容端点返回的顶层 results 项 */
interface CompatibleRerankItem {
    index: number;
    relevance_score: number;
    document?: string | { text?: string };
}

/** 原生端点返回的 output.results 项 */
interface NativeRerankItem {
    index: number;
    relevance_score: number;
    document?: { text?: string };
}

export function createDashScopeRerankModel(
    modelId: string,
    provider: Provider,
): RerankingModelV4 {
    const apiKey = provider.apiKey;
    const { endpoint, kind } = resolveRerankEndpoint(provider.baseUrl);

    return {
        specificationVersion: 'v4',
        provider: 'alibaba-dashscope',
        modelId,

        async doRerank({
            documents,
            query,
            topN,
            headers: callHeaders,
            abortSignal,
        }: RerankingModelV4CallOptions): Promise<RerankingModelV4Result> {
            const normalizedDocs = normalizeDocuments(documents);

            let body: Record<string, unknown>;

            if (kind === 'openai-compatible') {
                // 兼容端点：扁平结构
                body = {
                    model: modelId,
                    query,
                    documents: normalizedDocs,
                };
                if (topN !== undefined) {
                    body.top_n = topN;
                }
            } else {
                // 原生端点：嵌套结构
                body = {
                    model: modelId,
                    input: {
                        query,
                        documents: normalizedDocs,
                    },
                };
                if (topN !== undefined) {
                    body.parameters = { top_n: topN };
                }
            }

            const requestHeaders: Record<string, string> = {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                ...callHeaders,
            };

            const response = await fetch(endpoint, {
                method: 'POST',
                headers: requestHeaders,
                body: JSON.stringify(body),
                signal: abortSignal,
            });

            if (!response.ok) {
                const errorText = await response.text().catch(() => '');
                throw new Error(
                    `DashScope rerank request failed: ${response.status} ${response.statusText}` +
                    (errorText ? ` — ${errorText}` : '') +
                    ` [endpoint=${endpoint}]`,
                );
            }

            const data = (await response.json()) as Record<string, unknown>;

            let results: Array<{ index: number; relevance_score: number }>;

            if (kind === 'openai-compatible') {
                // 兼容端点：顶层 results
                const topLevel = data.results as CompatibleRerankItem[] | undefined;
                if (!Array.isArray(topLevel)) {
                    throw new Error(
                        `DashScope compatible rerank response missing top-level \`results\` array ` +
                        `[endpoint=${endpoint}]`,
                    );
                }
                results = topLevel;
            } else {
                // 原生端点：output.results
                const output = data.output as
                    | { results?: NativeRerankItem[] }
                    | undefined;
                if (!Array.isArray(output?.results)) {
                    throw new Error(
                        `DashScope native rerank response missing \`output.results\` array ` +
                        `[endpoint=${endpoint}]`,
                    );
                }
                results = output.results;
            }

            const ranking = results.map((item) => ({
                index: item.index,
                relevanceScore: item.relevance_score,
            }));

            return { ranking };
        },
    };
}
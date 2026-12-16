import { throwNotfound } from '$libs/utils/err.js';
import { IRunnerContext } from '$types/blueprint/context.js';
import { ModelTags } from '$types/shared/model.js';
import type {
    TranscriptionModelV4,
    TranscriptionModelV4CallOptions,
    TranscriptionModelV4Result,
} from '@ai-sdk/provider';
import Logger from 'electron-log/main.js';
import { createTranscriptionModel } from '../factory/transcription/index.js';
import {
    isAbortError,
    isRetryableError,
    mergeAbortSignal,
} from './abort-utils.js';
import { selectCandidates, SortStrategy, type Candidate } from './candidate.js';
import { attemptExact } from './exact.js';

export interface GetSmartASROptions {
    requiredAbilities?: ModelTags[];
    preferVersion?: ModelTags;
    minScore?: number;
    modelPattern?: RegExp;
    exact?: { providerId: string; modelId: string };
    sort?: SortStrategy;
}

function buildASRProxy(
    candidates: Candidate[],
    ctx?: IRunnerContext,
): TranscriptionModelV4 {
    const models = candidates.map((c) => ({
        c,
        model: createTranscriptionModel(c.provider, c.model.id),
    }));

    const first = models[0].model;

    const proxy: TranscriptionModelV4 = {
        specificationVersion: first.specificationVersion,
        provider: first.provider,
        modelId: first.modelId,

        async doGenerate(
            options: TranscriptionModelV4CallOptions,
        ): Promise<TranscriptionModelV4Result> {
            let lastErr: unknown;
            const merged = mergeAbortSignal(options, ctx);

            for (let i = 0; i < models.length; i++) {
                if (ctx?.isAborted) {
                    throw new DOMException('Aborted by context', 'AbortError');
                }
                const { c, model } = models[i];
                try {
                    return await c.limiter.run(() => model.doGenerate(merged));
                } catch (e) {
                    lastErr = e;
                    if (isAbortError(e) || ctx?.isAborted) {
                        (ctx?.warn ?? Logger.warn)(
                            `[asr] 已取消,终止 fallback (${c.provider.id}::${c.model.id})`,
                        );
                        throw e;
                    }
                    (ctx?.warn ?? Logger.warn)(
                        `🚨 [asr] 候选 [${c.provider.id}::${c.model.id}] 失败,尝试下一个...`,
                    );
                    if (!isRetryableError(e)) throw e;
                }
            }
            throw lastErr;
        },
    };

    return proxy;
}

export function getSmartASR(
    opts: GetSmartASROptions = {},
    ctx?: IRunnerContext,
): TranscriptionModelV4 {
    // ========== 分支 1:精确指定 ==========
    // modelNotFound: throw(默认) / continue(转负载均衡) / force(伪造 model 继续)
    if (opts.exact) {
        const attempt = attemptExact(opts.exact, 'getSmartASR', ctx);
        if (attempt.action === 'throw') throwNotfound(attempt.message);
        if (attempt.action === 'use') return buildASRProxy([attempt.candidate], ctx);
        // action === 'continue': 落到下方普通候选流程
    }

    // ========== 分支 2:能力筛选 + 正则 + fallback ==========
    let candidates = selectCandidates({
        category: ModelTags.AudioUnderstanding, // ASR 属于音频理解
        requiredAbilities: opts.requiredAbilities,
        preferVersion: opts.preferVersion,
        minScore: opts.minScore,
        sort: opts.sort,
    });

    if (opts.modelPattern) {
        candidates = candidates.filter((c) => opts.modelPattern!.test(c.model.id));
    }

    if (candidates.length === 0) {
        throwNotfound(
            `[getSmartASR] 无满足要求的 ASR 模型 abilities=[${(
                opts.requiredAbilities ?? []
            ).join(', ')}] preferVersion=${opts.preferVersion ?? '任意'} minScore=${opts.minScore ?? 0
            }${opts.modelPattern ? ` pattern=${opts.modelPattern}` : ''}`,
        );
    }

    return buildASRProxy(candidates, ctx);
}
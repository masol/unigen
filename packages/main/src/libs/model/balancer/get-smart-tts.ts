import { throwNotfound } from '$libs/utils/err.js';
import { IRunnerContext } from '$types/blueprint/context.js';
import { ModelTags } from '$types/shared/model.js';
import type {
    SpeechModelV4,
    SpeechModelV4CallOptions,
    SpeechModelV4Result,
} from '@ai-sdk/provider';
import Logger from 'electron-log/main.js';
import { createSpeechModel } from '../factory/speech/index.js';
import {
    isAbortError,
    isRetryableError,
    mergeAbortSignal,
} from './abort-utils.js';
import { selectCandidates, SortStrategy, type Candidate } from './candidate.js';
import { attemptExact } from './exact.js';

export interface GetSmartTTSOptions {
    requiredAbilities?: ModelTags[];
    preferVersion?: ModelTags;
    minScore?: number;
    modelPattern?: RegExp;
    exact?: { providerId: string; modelId: string };
    sort?: SortStrategy;
}

function buildTTSProxy(
    candidates: Candidate[],
    ctx?: IRunnerContext,
): SpeechModelV4 {
    const models = candidates.map((c) => ({
        c,
        model: createSpeechModel(c.provider, c.model.id),
    }));

    const first = models[0].model;

    const proxy: SpeechModelV4 = {
        specificationVersion: first.specificationVersion,
        provider: first.provider,
        modelId: first.modelId,

        async doGenerate(
            options: SpeechModelV4CallOptions,
        ): Promise<SpeechModelV4Result> {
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
                            `[tts] 已取消,终止 fallback (${c.provider.id}::${c.model.id})`,
                        );
                        throw e;
                    }
                    (ctx?.warn ?? Logger.warn)(
                        `🚨 [tts] 候选 [${c.provider.id}::${c.model.id}] 失败,尝试下一个...`,
                    );
                    if (!isRetryableError(e)) throw e;
                }
            }
            throw lastErr;
        },
    };

    return proxy;
}

export function getSmartTTS(
    opts: GetSmartTTSOptions = {},
    ctx?: IRunnerContext,
): SpeechModelV4 {
    // ========== 分支 1:精确指定 ==========
    // modelNotFound: throw(默认) / continue(转负载均衡) / force(伪造 model 继续)
    if (opts.exact) {
        const attempt = attemptExact(opts.exact, 'getSmartTTS', ctx);
        if (attempt.action === 'throw') throwNotfound(attempt.message);
        if (attempt.action === 'use') return buildTTSProxy([attempt.candidate], ctx);
        // action === 'continue': 落到下方普通候选流程
    }

    // ========== 分支 2:能力筛选 + 正则 + fallback ==========
    let candidates = selectCandidates({
        category: ModelTags.AudioGeneration, // TTS 属于音频生成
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
            `[getSmartTTS] 无满足要求的 TTS 模型 abilities=[${(
                opts.requiredAbilities ?? []
            ).join(', ')}] preferVersion=${opts.preferVersion ?? '任意'} minScore=${opts.minScore ?? 0
            }${opts.modelPattern ? ` pattern=${opts.modelPattern}` : ''}`,
        );
    }

    return buildTTSProxy(candidates, ctx);
}
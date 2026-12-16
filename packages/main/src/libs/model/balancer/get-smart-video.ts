import { throwNotfound, throwUnprocessable } from '$libs/utils/err.js';
import { IRunnerContext } from '$types/blueprint/context.js';
import { ModelTags } from '$types/shared/model.js';
import type {
    Experimental_VideoModelV4 as VideoModelV4,
    Experimental_VideoModelV4CallOptions as VideoModelV4CallOptions,
    Experimental_VideoModelV4Result as VideoModelV4Result,
} from '@ai-sdk/provider';
import Logger from 'electron-log/main.js';
import { createVideoModel } from '../factory/video/index.js';
import {
    isAbortError,
    isRetryableError,
    mergeAbortSignal,
} from './abort-utils.js';
import { selectCandidates, SortStrategy, type Candidate } from './candidate.js';
import { attemptExact } from './exact.js';

export interface GetSmartVideoOptions {
    requiredAbilities?: ModelTags[];
    preferVersion?: ModelTags;
    minScore?: number;
    modelPattern?: RegExp;
    exact?: { providerId: string; modelId: string };
    /** 候选排序策略,默认 VersionDesc */
    sort?: SortStrategy;
}

function buildVideoProxy(
    candidates: Candidate[],
    ctx?: IRunnerContext,
): VideoModelV4 {
    const models = candidates.map((c) => ({
        c,
        model: createVideoModel(c.provider, c.model.id),
    }));

    const first = models[0].model;

    const proxy: VideoModelV4 = {
        specificationVersion: first.specificationVersion,
        provider: first.provider,
        modelId: first.modelId,
        maxVideosPerCall: first.maxVideosPerCall,
        async doGenerate(
            options: VideoModelV4CallOptions,
        ): Promise<VideoModelV4Result> {
            let lastErr: unknown;
            const merged = mergeAbortSignal(options, ctx);

            for (let i = 0; i < models.length; i++) {
                if (ctx?.isAborted) {
                    throwUnprocessable('Aborted by context,AbortError');
                }
                const { c, model } = models[i];

                const doGenerate = model?.doGenerate;
                if (!doGenerate) {
                    lastErr = new Error(
                        `[video] 模型 [${c.provider.id}::${c.model.id}] 不支持 doGenerate（仅实现了 start/status）`,
                    );
                    (ctx?.warn ?? Logger.warn)(String(lastErr));
                    continue;
                }

                try {
                    return await c.limiter.run(() => doGenerate.call(model, merged));
                } catch (e) {
                    lastErr = e;
                    if (isAbortError(e) || ctx?.isAborted) {
                        (ctx?.warn ?? Logger.warn)(
                            `[video] 已取消,终止 fallback (${c.provider.id}::${c.model.id})`,
                        );
                        throw e;
                    }
                    (ctx?.warn ?? Logger.warn)(
                        `🚨 [video] 候选 [${c.provider.id}::${c.model.id}] 失败,尝试下一个...`,
                    );
                    if (!isRetryableError(e)) throw e;
                }
            }
            throw lastErr;
        },
    };

    return proxy;
}

export function getSmartVideo(
    opts: GetSmartVideoOptions = {},
    ctx?: IRunnerContext,
): VideoModelV4 {
    // ========== 分支 1:精确指定 ==========
    // modelNotFound: throw(默认) / continue(转负载均衡) / force(伪造 model 继续)
    if (opts.exact) {
        const attempt = attemptExact(opts.exact, 'getSmartVideo', ctx);
        if (attempt.action === 'throw') throwNotfound(attempt.message);
        if (attempt.action === 'use') return buildVideoProxy([attempt.candidate], ctx);
        // action === 'continue': 落到下方普通候选流程
    }

    // ========== 分支 2:能力筛选 + 正则 + fallback ==========
    let candidates = selectCandidates({
        category: ModelTags.VideoGeneration,
        requiredAbilities: opts.requiredAbilities,
        preferVersion: opts.preferVersion,
        minScore: opts.minScore,
        sort: opts.sort,
    });

    if (opts.modelPattern) {
        const re = opts.modelPattern;
        candidates = candidates.filter((c) => re.test(c.model.id));
    }

    if (candidates.length === 0) {
        throwNotfound(
            `[getSmartVideo] 无满足要求的 video 模型 abilities=[${(
                opts.requiredAbilities ?? []
            ).join(', ')}] preferVersion=${opts.preferVersion ?? '任意'} minScore=${opts.minScore ?? 0
            }${opts.modelPattern ? ` pattern=${opts.modelPattern}` : ''}`,
        );
    }

    return buildVideoProxy(candidates, ctx);
}
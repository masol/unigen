import { throwNotfound } from '$libs/utils/err.js';
import { IRunnerContext } from '$types/blueprint/context.js';
import { ModelTags } from '$types/shared/model.js';
import Logger from 'electron-log/main.js';
import { createBGMModel, type BGMModel } from '../factory/bgm/index.js';
import { selectCandidates, SortStrategy, type Candidate } from './candidate.js';
import { attemptExact } from './exact.js';

export interface GetSmartBGMOptions {
    requiredAbilities?: ModelTags[];
    preferVersion?: ModelTags;
    minScore?: number;
    modelPattern?: RegExp;
    exact?: { providerId: string; modelId: string };
    sort?: SortStrategy;
}

function buildBGMProxy(
    candidates: Candidate[],
    ctx?: IRunnerContext,
): BGMModel {
    const models = candidates.map((c) => ({
        c,
        model: createBGMModel(c.provider, c.model.id),
    }));

    const first = models[0].model;

    const proxy: BGMModel = {
        specificationVersion: first.specificationVersion,
        provider: first.provider,
        modelId: first.modelId,

        async doGenerate(options) {
            let lastErr: unknown;
            for (let i = 0; i < models.length; i++) {
                if (ctx?.isAborted) throw new DOMException('Aborted by context', 'AbortError');
                const { c, model } = models[i];
                try {
                    return await c.limiter.run(() => model.doGenerate(options));
                } catch (e) {
                    lastErr = e;
                    if (ctx?.isAborted) {
                        (ctx?.warn ?? Logger.warn)(
                            `[bgm] 已取消,终止 fallback (${c.provider.id}::${c.model.id})`,
                        );
                        throw e;
                    }
                    (ctx?.warn ?? Logger.warn)(
                        `🚨 [bgm] 候选 [${c.provider.id}::${c.model.id}] 失败,尝试下一个...`,
                    );
                }
            }
            throw lastErr;
        },
    };

    return proxy;
}

export function getSmartBGM(
    opts: GetSmartBGMOptions = {},
    ctx?: IRunnerContext,
): BGMModel {
    // ========== 分支 1:精确指定 ==========
    if (opts.exact) {
        const attempt = attemptExact(opts.exact, 'getSmartBGM', ctx);
        if (attempt.action === 'throw') throwNotfound(attempt.message);
        if (attempt.action === 'use') return buildBGMProxy([attempt.candidate], ctx);
        // action === 'continue': 落到下方普通候选流程
    }

    // ========== 分支 2:能力筛选 + 正则 + fallback ==========
    let candidates = selectCandidates({
        category: ModelTags.BGM,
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
            `[getSmartBGM] 无满足要求的 BGM 模型 abilities=[${(
                opts.requiredAbilities ?? []
            ).join(', ')}] preferVersion=${opts.preferVersion ?? '任意'} minScore=${opts.minScore ?? 0
            }${opts.modelPattern ? ` pattern=${opts.modelPattern}` : ''}`,
        );
    }

    return buildBGMProxy(candidates, ctx);
}
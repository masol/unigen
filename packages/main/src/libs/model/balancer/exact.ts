import { configService } from '$libs/store/index.js';
import type { IRunnerContext } from '$types/blueprint/context.js';
import type { Model } from '$types/index.js';
import Logger from 'electron-log/main.js';
import type { Candidate } from './candidate.js';
import { getLimiter, syncAndGetProviders } from './pool-registry.js';

/**
 * 精确指定 providerId + modelId 失败时的处理策略(来自 config `modelNotFound`)。
 *
 * - throw    : 直接抛出异常(默认,保持向后兼容)
 * - continue : 转为负载均衡 —— 放弃 exact,走普通候选选择流程
 * - force    : 假装模型存在 —— 若 provider 存在但 model 缺失,构造伪造 Model 继续;
 *              provider 本身缺失时无法伪造(工厂依赖 provider 字段),仍会抛出
 */
export type ModelNotFoundStrategy = 'throw' | 'continue' | 'force';

const DEFAULT_STRATEGY: ModelNotFoundStrategy = 'throw';

export function getModelNotFoundStrategy(): ModelNotFoundStrategy {
    const raw = configService().get('modelNotFound');
    if (raw === 'throw' || raw === 'continue' || raw === 'force') return raw;
    return DEFAULT_STRATEGY;
}

export type ExactAttempt =
    | { action: 'use'; candidate: Candidate }
    | { action: 'continue' }
    | { action: 'throw'; message: string };

/**
 * 统一处理"精确指定模型"的解析,集中封装:
 *   - provider/model/limiter 存在性检查
 *   - config:modelNotFound 三种策略的落地方案
 *   - 相应日志
 *
 * 各 smart getter 只需:
 *   const attempt = attemptExact(opts.exact, 'getSmartXxx', ctx);
 *   if (attempt.action === 'throw') throwNotfound(attempt.message);
 *   if (attempt.action === 'use') return buildXxxProxy([attempt.candidate], ctx);
 *   // 剩余即 'continue': 落到普通候选流程
 */
export function attemptExact(
    exact: { providerId: string; modelId: string },
    callerName: string,
    ctx?: IRunnerContext,
): ExactAttempt {
    const { providerId, modelId } = exact;
    const strategy = getModelNotFoundStrategy();
    const warn = ctx?.warn ?? Logger.warn;
    const providers = syncAndGetProviders();

    // ---- 1) provider ----
    const pv = providers.find((p) => p.id === providerId);
    if (!pv) {
        if (strategy === 'continue') {
            warn(
                `[${callerName}] 精确指定失败:找不到供应商 "${providerId}",continue 策略 → 转为负载均衡`,
            );
            return { action: 'continue' };
        }
        // force 无法伪造一个完整的 Provider 对象(工厂依赖 provider 字段)
        return {
            action: 'throw',
            message:
                `[${callerName}] 精确指定失败:找不到供应商 "${providerId}"` +
                (strategy === 'force' ? ' (force 策略无法伪造 provider)' : ''),
        };
    }

    // ---- 2) limiter ----
    const limiter = getLimiter(providerId);
    if (!limiter) {
        if (strategy === 'continue') {
            warn(
                `[${callerName}] 精确指定失败:供应商 "${providerId}" 无并发通道,continue 策略 → 转为负载均衡`,
            );
            return { action: 'continue' };
        }
        // limiter 是不可伪造的基础设施,无论哪种策略都不能继续
        return {
            action: 'throw',
            message: `[${callerName}] 精确指定失败:供应商 "${providerId}" 无并发通道`,
        };
    }

    // ---- 3) model ----
    const model = pv.models.find((m) => m.id === modelId);
    if (!model) {
        if (strategy === 'continue') {
            warn(
                `[${callerName}] 精确指定失败:供应商 "${providerId}" 下无模型 "${modelId}",continue 策略 → 转为负载均衡`,
            );
            return { action: 'continue' };
        }
        if (strategy === 'force') {
            warn(
                `[${callerName}] 精确指定失败:供应商 "${providerId}" 下无模型 "${modelId}",force 策略 → 伪造 Model 继续`,
            );
            // 工厂函数只依赖 provider + modelId,伪造的 Model 仅需保证 id 可读
            const fakeModel = { id: modelId, abilities: [] } as unknown as Model;
            return {
                action: 'use',
                candidate: { provider: pv, model: fakeModel, limiter },
            };
        }
        return {
            action: 'throw',
            message: `[${callerName}] 精确指定失败:供应商 "${providerId}" 下无模型 "${modelId}"`,
        };
    }

    return {
        action: 'use',
        candidate: { provider: pv, model, limiter },
    };
}
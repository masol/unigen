// index.ts
import { throwPrecondition } from '$libs/utils/err.js';
import { type Provider } from '$types/index.js';
import Logger from 'electron-log/main.js';
import type { RerankOp } from '../type.js';
import { createRerankImpl } from './provider.js';


/**
 * 使用外部 Provider 创建 rerank 模型。
 *
 * 保留 provider 可选参数仅用于源码兼容；本地 node-llama-cpp 已移除，
 * 运行时必须传入支持 rerank 的外部 Provider。
 */
export async function createRerank(
    modelId: string,
    provider?: Provider,
): Promise<RerankOp> {
    if (!provider) {
        throwPrecondition(
            '本地 node-llama-cpp 重排已移除；请传入支持 rerank 的外部 Provider。',
        );
    }

    Logger.debug(
        `[createRerank] provider=${provider.id}, model=${modelId}`,
    );

    return createRerankImpl(modelId, provider);
}
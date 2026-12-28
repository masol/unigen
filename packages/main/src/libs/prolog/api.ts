import type { ISessionService } from '$types/blueprint/services.js';
import type { PrologQueryOptions, PrologQueryResult } from './types.js';

export interface SwiplService {
    ensureSwipl(
        basePath: string,
        instanceId?: string,
    ): Promise<SwiplInstance>;
    releaseSwipl(basePath: string, instanceId?: string): Promise<void>;
    shutdown(): Promise<void>;
}

/**
 * 一个项目的 Swipl 实例代理。
 *
 * 新模型下实例不再持有 clause 池、不再写数据库；它只负责：
 *   - 读取磁盘上的 .pl 文件（由 LLM 维护）；
 *   - 在每次 query 前保证 worker 中加载的是最新文件；
 *   - 转发 query 到 SWI-Prolog worker。
 */
export interface SwiplInstance extends ISessionService {
    readonly basePath: string;
    readonly instanceId: string;

    query(
        query: string,
        options?: PrologQueryOptions,
    ): Promise<PrologQueryResult>;
}
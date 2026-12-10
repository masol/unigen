import type { ISessionService } from '$types/blueprint/services.js';

/** History 会话服务类型标识。 */
export const HISTORY_SERVICE_TYPE = 'history' as const;

/** History 会话服务选项。 */
export interface IHistoryServiceOptions {
    /**
     * 是否禁用完整历史记录。
     *
     * 未提供时按 false 处理。
     */
    readonly nofullhist?: boolean;

    /**
     * 是否禁用历史记录。
     *
     * 未提供时按 false 处理。
     */
    readonly nohist?: boolean;
}

/**
 * History 会话服务。
 *
 * 该服务只承载会话级历史策略标志；具体历史读写行为由使用方根据标志实现。
 * 该服务无内部可变状态；配置变化时，应由宿主创建新实例并替换旧实例。
 */
export interface IHistoryService extends ISessionService {
    readonly type: typeof HISTORY_SERVICE_TYPE;

    /** 是否禁用完整历史记录。默认 false。 */
    readonly nofullhist: boolean;

    /** 是否禁用历史记录。默认 false。 */
    readonly nohist: boolean;
}
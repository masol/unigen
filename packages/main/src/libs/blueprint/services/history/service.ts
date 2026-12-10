import {
    HISTORY_SERVICE_TYPE,
    type IHistoryService,
    type IHistoryServiceOptions,
} from './types.js';

/**
 * History 会话服务。
 *
 * 职责：承载当前会话的历史记录策略标志。
 *
 * 该服务不持有外部资源，因此无需实现 `close`。
 */
export class HistoryService implements IHistoryService {
    readonly type = HISTORY_SERVICE_TYPE;
    readonly nofullhist: boolean;
    readonly nohist: boolean;

    constructor(options: IHistoryServiceOptions = {}) {
        this.nofullhist = normalizeFlag(options.nofullhist, 'nofullhist');
        this.nohist = normalizeFlag(options.nohist, 'nohist');
    }
}

function normalizeFlag(value: unknown, name: string): boolean {
    if (value === undefined) {
        return false;
    }

    if (typeof value !== 'boolean') {
        throw new TypeError(`[HistoryService] ${name} must be a boolean when provided.`);
    }

    return value;
}

export { HISTORY_SERVICE_TYPE } from './types.js';
export type { IHistoryService, IHistoryServiceOptions } from './types.js';


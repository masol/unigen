// packages/main/src/libs/channels/index.ts
/**
 * 通道子系统统一导出。
 */
export * from './api.js';

export type * from '$types/shared/channels.js';

export { channelSchema } from '../store/channels.schema.js';
export { dispatchEvent } from './event/index.js';
export { ChannelManager } from './manager.js';
export { dispatchMessage } from './messages/index.js';
export { defaultProviders } from './providers/index.js';

export { channelsOrpc } from './orpc.js';

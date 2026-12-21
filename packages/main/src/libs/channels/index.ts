// packages/main/src/libs/channels/index.ts
/**
 * 通道子系统统一导出。
 */
export * from './api.js';

export type * from '$types/shared/channels.js';

export { channelSchema } from '../store/channels.schema.js';
export { ChannelManager } from './manager.js';
export { dispatchChannelEvent } from './messages/index.js';
export { defaultProviders } from './providers/index.js';
export { channelsRpc } from './rpc.js';

// orpc 过程：agentDir 绑定项目 / 启停控制。
// 与 `channelsRpc` 并存 —— 后者是通用薄封装，前者只覆盖需要跨模块
// 协同的两个写动作（会写 configStore + 联动生命周期 + 广播 im 目标）。
export { channelsOrpc } from './orpc.js';

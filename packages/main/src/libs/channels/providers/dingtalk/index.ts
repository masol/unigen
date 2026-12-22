// packages/main/src/libs/channels/providers/dingtalk/index.ts
/**
 * 钉钉（DingTalk）通道 Provider。
 *
 * 与飞书（LarkSuite）Provider 结构完全对齐：
 *   - `metadata` 提供 UI 目录所需静态信息；
 *   - `create` 只接收 bootstrap（storageDir 等），不注入 sink；
 *     通道事件通过 `dispatchEvent` 上报。
 *
 * 命名：type = `'dingtalk'`。
 */
import type { ChannelMetadata } from '$types/shared/channels.js';
import type { ChannelProvider } from '../../api.js';
import { DingTalkChannel } from './channel.js';

const metadata: ChannelMetadata = {
    type: 'dingtalk',
    name: '钉钉',
    icon: 'dingtalk',
    loginMethod: 'qr',
    description: '钉钉机器人通道（Stream 模式），扫码关联后即可收发文本消息。',
};

export const dingtalkProvider: ChannelProvider = {
    type: 'dingtalk',
    metadata,
    create: (bootstrap) => new DingTalkChannel(bootstrap),
};
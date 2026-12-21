// packages/main/src/libs/channels/providers/wechat/index.ts
/**
 * 微信通道 Provider。
 *
 * v2 变化：`create` 增加第二参数 `sink`，透传给 `WeChatChannel`。
 */
import type { ChannelMetadata } from '$types/shared/channels.js';
import type { ChannelProvider } from '../../api.js';
import { WeChatChannel } from './channel.js';

const metadata: ChannelMetadata = {
    type: 'wechat',
    name: '微信',
    icon: 'wechat',
    loginMethod: 'qr',
    description: '微信机器人通道，支持扫码登录、文本 / 图文消息收发。',
};

export const wechatProvider: ChannelProvider = {
    type: 'wechat',
    metadata,
    create: (bootstrap, sink) => new WeChatChannel(bootstrap, sink),
};
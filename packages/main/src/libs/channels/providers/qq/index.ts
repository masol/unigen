// packages/main/src/libs/channels/providers/qq/index.ts
/**
 * QQ 通道 Provider。
 *
 * 与飞书 / 微信 / 钉钉 Provider 结构完全对齐：
 *   - `metadata` 提供 UI 目录所需静态信息；
 *   - `create` 只接收 bootstrap（storageDir 等），不注入 sink；
 *     通道事件通过 `dispatchEvent` 上报。
 *
 * 命名：type = `'qq'`。
 */
import type { ChannelMetadata } from '$types/shared/channels.js';
import type { ChannelProvider } from '../../api.js';
import { QQChannel } from './channel.js';

const metadata: ChannelMetadata = {
    type: 'qq',
    name: 'QQ',
    icon: 'qq',
    loginMethod: 'qr',
    description: 'QQ 机器人通道，扫码关联后即可收发文本 / 图文消息。',
};

export const qqProvider: ChannelProvider = {
    type: 'qq',
    metadata,
    create: (bootstrap) => new QQChannel(bootstrap),
};
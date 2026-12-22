// packages/main/src/libs/channels/providers/larksuite/index.ts
/**
 * 飞书（LarkSuite）通道 Provider。
 *
 * 与微信（WeChat）Provider 结构完全对齐：
 *   - `metadata` 提供 UI 目录所需静态信息；
 *   - `create` 只接收 bootstrap（storageDir 等），不注入 sink；
 *     通道事件通过 `dispatchEvent` 上报。
 *
 * 命名：type = `'larksuite'`（与 SDK 包名一致；面向国际/国内的统一标识）。
 */
import type { ChannelMetadata } from '$types/shared/channels.js';
import type { ChannelProvider } from '../../api.js';
import { LarkSuiteChannel } from './channel.js';

const metadata: ChannelMetadata = {
    type: 'larksuite',
    name: '飞书',
    icon: 'larksuite',
    loginMethod: 'qr',
    description: '飞书机器人通道，支持扫码创建/授权应用、文本 / 图文消息收发。',
};

export const larksuiteProvider: ChannelProvider = {
    type: 'larksuite',
    metadata,
    create: (bootstrap) => new LarkSuiteChannel(bootstrap),
};
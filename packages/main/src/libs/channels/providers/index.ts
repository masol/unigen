// packages/main/src/libs/channels/providers/index.ts
/**
 * 内置通道 Provider 注册表。
 *
 * 新增通道类型的分步指南：
 *   1) 扩展 `ChannelType`（`types/shared/channels.ts`）；
 *   2) 在 `providers/` 下新建 `<type>/index.ts`，导出 provider；
 *   3) 在下方 `defaultProviders()` 中追加一行。
 *
 * Manager 构造期一次性读取此列表；之后不再变更（运行期扩展可用
 * `manager.registerProvider()` —— 但出于接口保持最小，暂不暴露）。
 */
import type { ChannelProvider } from '../api.js';
import { dingtalkProvider } from './dingtalk/index.js';
import { larksuiteProvider } from './larksuite/index.js';
import { qqProvider } from './qq/index.js';
import { wechatProvider } from './wechat/index.js';

export function defaultProviders(): ChannelProvider[] {
    return [wechatProvider, larksuiteProvider, dingtalkProvider, qqProvider];
}
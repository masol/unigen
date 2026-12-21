// packages/renderer/src/route/page/settings/channels/channelsCatalog.ts
//
// 通道目录：客户端写死。
//
// 设计取舍：
//   - 通道「可用集合」是稳定的、服务端可控的清单，客户端不消费远端目录，
//     避免「通道在服务端注册、客户端不知情」的布局抖动；
//   - 这里的 metadata（name / description / loginMethod / icon）
//     与主进程 ChannelProvider.metadata 对齐，但**不共享**——服务端
//     metadata 是通道生命周期/发现的锚点，客户端 metadata 是 UI 呈现的锚点；
//     两者分治可以避免 UI 文案与运行期元信息耦合；
//   - 后续服务端新增通道（比如 telegram）时，客户端在这里追加一条即可，
//     无需其它层改动。
//
// 注意：`ChannelType` 是共享字面量（`@app/main/types`），确保与主进程
// RPC / 配置持久化一致；新增通道需**两端同步**扩展该联合类型。

import type {
    ChannelLoginMethod,
    ChannelType,
} from '@app/main/types';

export interface ChannelCatalogEntry {
    type: ChannelType;
    /** 显示名称（中文） */
    name: string;
    /** 一句话简介，卡片副标题使用 */
    description: string;
    /** 登录方式（静态 metadata，非运行时状态） */
    loginMethod: ChannelLoginMethod;
    /** 卡片图标（Svelte 组件） */
    icon: string;
}

/**
 * 通道目录（**固定、写死**）。
 *
 * 目前仅 `wechat`。未来服务端新增通道时，**同时**扩展：
 *   - `packages/main/src/types/shared/channels.ts` 的 `ChannelType` 联合类型；
 *   - 本文件 `CHANNEL_CATALOG`；
 *   - 主进程 `providers/index.ts` 注册对应 `ChannelProvider`。
 */
export const CHANNEL_CATALOG: readonly ChannelCatalogEntry[] = [
    {
        type: 'wechat',
        name: '微信',
        description: '微信机器人通道，支持文本 / 图文消息收发。',
        loginMethod: 'qr',
        icon: "IconBrandWechat",
    },
];

/** 登录方式 → 用户可读文案。 */
export const LOGIN_METHOD_LABEL: Record<ChannelLoginMethod, string> = {
    qr: '二维码登录',
    oauth: 'OAuth',
    token: 'Token',
    none: '无需登录',
};
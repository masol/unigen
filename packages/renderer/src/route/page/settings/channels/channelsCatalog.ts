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

/** 登录方式 → 用户可读文案（徽章用）。 */
export const LOGIN_METHOD_LABEL: Record<ChannelLoginMethod, string> = {
    qr: '二维码关联',
    oauth: 'OAuth',
    token: 'Token',
    none: '无需关联',
};

/**
 * 登录方式 → 关联动作文案（用于 `请使用微信扫一扫${...}`）。
 *
 * 之所以按 loginMethod 数据化：未来会有多种关联方式（oauth / token），
 * 它们对应的动词不同（如 oauth→授权），避免在弹窗内硬编码「登录」。
 */
export const LINK_METHOD: Record<ChannelLoginMethod, string> = {
    qr: '关联',
    oauth: '授权',
    token: '填写 Token',
    none: '关联',
};

/**
 * 卡片状态按钮文案：
 *   - `unauthenticated`：尚未关联时的 CTA；
 *   - `authenticated`：已关联后的 CTA（点击→走一遍新扫码流程）。
 *
 * 文案精简为「关联 / 重新关联」——不再拼「未关联，点击关联」/
 * 「已关联，点击重新关联」这种状态句。原因：
 *   - 按钮已不再与「未关联 button 突出 / 已关联 button 弱化」的视觉分裂
 *     绑定，视觉统一后，超长文案在窄卡片上会换行/压缩其他内容；
 *   - `title` / `aria-label` 复用同一 `actionLabel`，语义清晰；
 *   - 「关联」而非「登录」——核心语义是把 agent 关联到聊天工具，
 *     「登录」只是其中一种实现手段。
 */
export const STATUS_ACTION_LABEL = {
    unauthenticated: '关联',
    authenticated: '重新关联',
} as const;
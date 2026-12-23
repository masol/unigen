// packages/renderer/src/lib/store/channel/channelsCatalog.ts
//
// 通道目录：客户端写死。
//
// v7 命名修正：
//   - `STATUS_ACTION_LABEL.unlinked` / `STATUS_ACTION_LABEL.linked`
//     替代旧 `unauthenticated` / `authenticated`。
//   - 卡片 CTA 文案沿用「关联 / 重新关联」，但代码字段名对应持久化
//     `linked`，与主进程语义一一对应。
//
// v12：新增 QQ 机器人目录项。
//
// v13：微信文案更新 —— 提醒用户该通道的 session 无法续签
//      （微信 iLink 无 refresh token），最长约 24 小时后必须重扫。

import type {
    ChannelLoginMethod,
    ChannelType,
} from '@app/main/types';

export interface ChannelCatalogEntry {
    type: ChannelType;
    name: string;
    description: string;
    loginMethod: ChannelLoginMethod;
    icon: string;
}

export const CHANNEL_CATALOG: readonly ChannelCatalogEntry[] = [
    {
        type: 'wechat',
        name: '微信',
        description: '微信机器人通道，最长24小时自动取关。',
        loginMethod: 'qr',
        icon: 'IconBrandWechat',
    },
    {
        type: 'larksuite',
        name: '飞书',
        description: '飞书机器人通道，扫码关联后即可收发文本 / 图文消息。',
        loginMethod: 'qr',
        icon: 'IconRobot',
    },
    {
        type: 'dingtalk',
        name: '钉钉',
        description: '钉钉机器人通道（Stream 模式），扫码关联后即可收发文本消息。',
        loginMethod: 'qr',
        icon: 'IconRobot',
    },
    {
        type: 'qq',
        name: 'QQ',
        description: 'QQ 机器人通道，扫码关联后即可收发文本 / 图文消息。',
        loginMethod: 'qr',
        icon: 'IconBrandQq',
    },
];

export const LOGIN_METHOD_LABEL: Record<ChannelLoginMethod, string> = {
    qr: '二维码',
    oauth: 'OAuth',
    token: 'Token',
    none: '无需关联',
};

export const LINK_METHOD: Record<ChannelLoginMethod, string> = {
    qr: '关联',
    oauth: '授权',
    token: '填写 Token',
    none: '关联',
};

export const STATUS_ACTION_LABEL = {
    unlinked: '关联',
    linked: '关联新账号',
} as const;
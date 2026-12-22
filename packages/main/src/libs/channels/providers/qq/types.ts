// packages/main/src/libs/channels/providers/qq/types.ts
/**
 * QQ 通道内部类型。
 *
 * 这些类型不属于 `types/shared/channels.ts` 的公共契约（跨 orpc / IPC
 * 边界），只是通道实现内部使用，所以放在同目录下。
 */
import type { ChannelMessageKind } from '$types/shared/channels.js';

/** 扫码后拿到的 QQ 机器人凭据（持久化到 credentials.json）。 */
export interface QQCredentials {
    appId: string;
    appSecret: string;
}

/** 缓存的一条入站消息，供 `send()` 定位回复目标（`replyTarget`）。 */
export interface CachedMessage {
    messageId: string;
    userId: string;
    /** SDK 抽象的回复目标（`sendText / sendImage / ...` 的第一参数）。 */
    replyTarget: unknown;
    messageType: string;
    timestamp: number;
    text: string;
    type: ChannelMessageKind;
}

/**
 * QQ C2C 消息的 `author` 对象。
 *
 * 与 C2C_MESSAGE_CREATE 事件体的 `author` 字段结构一致：
 *   - `id` / `user_openid` 在 C2C 场景下通常相同；
 *   - `username` 是用户昵称；
 *   - `bot` / `avatar` / `union_openid` 为补充字段。
 *
 * ⚠ SDK 把原始 payload **原封不动**保留在 `msg.author` 上，
 *    因此本对象可以作为 `msg.senderId` 之外的可靠兜底来源。
 */
export interface QQInboundAuthor {
    id?: string;
    user_openid?: string;
    union_openid?: string;
    username?: string;
    bot?: boolean;
    avatar?: string;
}

/**
 * `bot.on('message')` 的 `msg` 载荷结构视图。
 *
 * ⚠ **重要：字段名按 `@tencent-connect/qqbot-nodejs` 实际归一化行为声明，
 *    而非协议层原始结构。**
 *
 * 经诊断日志确认，SDK 会把 `C2C_MESSAGE_CREATE` 等原始事件**归一化后
 * 铺平到 `msg` 顶层**，实际字段为：
 *
 *   - `messageId`   ← 消息 id（无 `id`）
 *   - `msgType`     ← 消息类型（无 `type` / `message_type`）
 *   - `senderId`    ← 发送者 id（可能在某些场景下为空）
 *   - `author`      ← 原始 payload 的 `author`（结构完整，含 `id`）
 *   - `content`     ← 文本内容（字符串）
 *   - `timestamp`   ← 时间（可能是 ISO 字符串）
 *   - `attachments` ← 附件列表
 *   - `messageScene` / `msgElements` / `refMsgIdx` / `msgIdx` / `kind` / `rawEventType`
 *   - `raw`         ← **原始 payload**（完整 event body，兜底用）
 *   - `replyTarget` ← SDK 注入的回复目标
 *
 * 本类型**同时**保留协议层别名字段（`id` / `type` / `message_id` / `senderId`），
 * 作为「未来 SDK 改版 / 不同通道类型」的兜底，不代表现阶段一定会出现。
 */
export interface QQInboundMessage {
    // ── 归一化后的主字段（日志确证）──────────────
    messageId?: string;
    msgType?: string | number;
    senderId?: string;
    author?: QQInboundAuthor;
    content?: unknown;
    timestamp?: number | string;
    attachments?: Array<{
        url?: string;
        contentType?: string;
        filename?: string;
        size?: number;
    }>;
    kind?: string;
    rawEventType?: string;
    messageScene?: Record<string, unknown>;
    msgElements?: unknown;
    refMsgIdx?: string;
    msgIdx?: string;
    replyTarget?: unknown;

    // ── 协议层 / 通用别名（兜底用，不依赖）──────
    id?: string;
    message_id?: string;
    type?: string | number;
    message_type?: string | number;
    sender_id?: string;
    senderName?: string;
    quoted?: { id?: string };
    reply_to_message_id?: string;

    /** 原始 event body（日志确证存在，作为终极兜底）。 */
    raw?: QQInboundMessage;
}
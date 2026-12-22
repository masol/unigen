// packages/main/src/libs/channels/providers/qq/utils.ts
/**
 * QQ 通道的纯工具函数（无副作用、无外部依赖）。
 *
 * 这几个函数都在「入站附件落盘」链路里，与通道状态无关，可以独立单测。
 */
import type { ChannelMessageKind } from '$types/shared/channels.js';
import type { QQInboundMessage } from './types.js';

/**
 * 从 MIME 类型推导消息类别。
 *
 * 与飞书 / 微信保持一致：`image/*` → image，`video/*` → video，
 * `audio/*` → voice，其余 → file。
 */
export function pickKindFromMime(
    mime: string | undefined,
): ChannelMessageKind {
    if (!mime) return 'file';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'voice';
    return 'file';
}

/**
 * 推导附件扩展名（保持与飞书 / 微信一致的白名单策略）。
 *
 *   - 优先取 fileName 的最后一个 `.ext`（只接受 `^\.[A-Za-z0-9]{1,8}$`，
 *     避免怪字符 / 路径分隔符）；
 *   - 否则按 kind 兜底。
 */
export function pickExtension(
    fileName: string | undefined,
    kind: ChannelMessageKind,
): string {
    if (fileName) {
        const dot = fileName.lastIndexOf('.');
        if (dot >= 0 && dot < fileName.length - 1) {
            const ext = fileName.slice(dot);
            if (/^\.[A-Za-z0-9]{1,8}$/.test(ext)) return ext;
        }
    }
    switch (kind) {
        case 'image':
            return '.jpg';
        case 'video':
            return '.mp4';
        case 'voice':
            return '.silk';
        default:
            return '.bin';
    }
}

/**
 * FNV-1a 32 位哈希：用于给附件名加后缀，避免同消息多附件重名。
 * 不引入 crypto 依赖（无安全需求，仅需要命名的唯一性）。
 */
export function hashString(s: string): number {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

// ── 入站字段归一化 ─────────────────────────────────────────────────────


const NUMERIC_MESSAGE_TYPE: Record<number, ChannelMessageKind> = {
    0: 'text',
    1: 'image',
    2: 'video',
    3: 'file',
    4: 'voice',
};

/**
 * 把消息类型归一化到 `ChannelMessageKind`。
 *
 * 接受字符串（`'text' / 'image' / ...`）或数字（`0..4`）；
 * 字符串形态下先做小写 + 数字解析，因此 `'0'` 也能被识别。
 */
export function normalizeMessageKind(
    type: string | number | undefined,
): ChannelMessageKind {
    if (typeof type === 'number') {
        return NUMERIC_MESSAGE_TYPE[type] ?? 'text';
    }
    if (typeof type === 'string') {
        const t = type.toLowerCase();
        if (t === 'image' || t === 'picture') return 'image';
        if (t === 'video') return 'video';
        if (t === 'voice' || t === 'audio') return 'voice';
        if (t === 'file') return 'file';
        const n = Number(t);
        if (Number.isFinite(n)) return NUMERIC_MESSAGE_TYPE[n] ?? 'text';
    }
    return 'text';
}


/**
 * 归一化入站时间戳。
 *
 * 支持三种输入：
 *   - number：< 1e12 视为秒，×1000；否则视为毫秒；
 *   - string：先 `Number`，NaN 再 `Date.parse`（兼容 "2026-12-23T02:33:59+08:00"）；
 *   - 其它 / 无效：返回 fallback（默认 Date.now()）。
 */
export function normalizeTimestamp(
    raw: number | string | undefined,
    fallback: number = Date.now(),
): number {
    if (typeof raw === 'number') {
        if (Number.isFinite(raw) && raw > 0) {
            return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
        }
        return fallback;
    }
    if (typeof raw === 'string') {
        const t = raw.trim();
        if (!t) return fallback;
        const n = Number(t);
        if (Number.isFinite(n) && n > 0) {
            return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
        }
        const parsed = Date.parse(t);
        if (Number.isFinite(parsed)) return parsed;
        return fallback;
    }
    return fallback;
}

/**
 * 消息 id —— 按 《SDK 实际归一化结构》 提取。
 *
 * 顺序：
 *   1) `messageId`（SDK 归一化后的主字段，日志确证）
 *   2) `id`（协议层兜底）
 *   3) `message_id`（协议层兜底）
 *   4) `raw.messageId` / `raw.id` / `raw.message_id`（终极兜底）
 */
function extractInboundId(msg: QQInboundMessage): string {
    const direct =
        (typeof msg.messageId === 'string' && msg.messageId.length > 0 && msg.messageId) ||
        (typeof msg.id === 'string' && msg.id.length > 0 && msg.id) ||
        (typeof msg.message_id === 'string' && msg.message_id.length > 0 && msg.message_id);
    if (direct) return direct;

    const raw = msg.raw;
    if (raw && typeof raw === 'object') {
        return (
            (typeof raw.messageId === 'string' && raw.messageId.length > 0 && raw.messageId) ||
            (typeof raw.id === 'string' && raw.id.length > 0 && raw.id) ||
            (typeof raw.message_id === 'string' && raw.message_id.length > 0 && raw.message_id) ||
            ''
        );
    }
    return '';
}

/**
 * 发送者 id / 用户名 —— 多重兜底。
 *
 * 顺序：
 *   1) `senderId`（SDK 归一化，可能为空）
 *   2) `author.id` / `author.user_openid` / `author.union_openid`（日志确证必有）
 *   3) `raw.author.id` / `raw.author.user_openid` / `raw.author.union_openid`（终极兜底）
 *   4) `sender_id` / `senderId`（协议层别名兜底）
 */
function extractSenderId(msg: QQInboundMessage): {
    userId: string;
    userName?: string;
} {
    // 1) senderId
    if (typeof msg.senderId === 'string' && msg.senderId.length > 0) {
        const u = pickUserName(msg, msg.author);
        return { userId: msg.senderId, ...(u ? { userName: u } : {}) };
    }
    // 2) author.*
    const a = msg.author;
    if (a && typeof a === 'object') {
        const id =
            (typeof a.id === 'string' && a.id.length > 0 && a.id) ||
            (typeof a.user_openid === 'string' && a.user_openid.length > 0 && a.user_openid) ||
            (typeof a.union_openid === 'string' && a.union_openid.length > 0 && a.union_openid) ||
            '';
        if (id) {
            const u = pickUserName(msg, a);
            return { userId: id, ...(u ? { userName: u } : {}) };
        }
    }
    // 3) raw.author.*
    const raw = msg.raw;
    if (raw && typeof raw === 'object' && raw.author) {
        const ra = raw.author;
        const id =
            (typeof ra.id === 'string' && ra.id.length > 0 && ra.id) ||
            (typeof ra.user_openid === 'string' && ra.user_openid.length > 0 && ra.user_openid) ||
            (typeof ra.union_openid === 'string' && ra.union_openid.length > 0 && ra.union_openid) ||
            '';
        if (id) {
            const u = pickUserName(msg, ra);
            return { userId: id, ...(u ? { userName: u } : {}) };
        }
    }
    // 4) 协议层别名兜底
    if (typeof msg.sender_id === 'string' && msg.sender_id.length > 0) {
        const u = msg.senderName?.trim();
        return { userId: msg.sender_id, ...(u ? { userName: u } : {}) };
    }
    return { userId: '' };
}

function pickUserName(
    msg: QQInboundMessage,
    author: QQInboundMessage['author'] | undefined,
): string | undefined {
    if (msg.senderName && msg.senderName.trim().length > 0) {
        return msg.senderName.trim();
    }
    if (author && typeof author.username === 'string' && author.username.length > 0) {
        return author.username;
    }
    return undefined;
}

/**
 * 消息类型 —— 按 《SDK 实际归一化结构》 提取。
 *
 * 顺序：
 *   1) `msgType`（SDK 归一化后的主字段，日志确证）
 *   2) `type`（协议层别名兜底）
 *   3) `message_type`（协议层数字枚举兜底）
 *   4) `raw.msgType` / `raw.message_type` / `raw.type`（终极兜底）
 */
function extractMessageType(
    msg: QQInboundMessage,
): string | number | undefined {
    if (msg.msgType !== undefined && msg.msgType !== null) return msg.msgType;
    if (msg.type !== undefined && msg.type !== null) return msg.type;
    if (msg.message_type !== undefined && msg.message_type !== null) {
        return msg.message_type;
    }
    const raw = msg.raw;
    if (raw && typeof raw === 'object') {
        if (raw.msgType !== undefined && raw.msgType !== null) return raw.msgType;
        if (raw.message_type !== undefined && raw.message_type !== null) {
            return raw.message_type;
        }
        if (raw.type !== undefined && raw.type !== null) return raw.type;
    }
    return undefined;
}

/**
 * 文本内容。
 *
 * `content` 在日志里是纯字符串；`msgElements` / 富文本等我们不解析，
 * 交由上层按 `attachments` 处理。
 * 若 content 在 raw 上且顶层缺失，则用 raw.content 兜底。
 */
function extractContentText(msg: QQInboundMessage): string {
    if (typeof msg.content === 'string') return msg.content;
    const raw = msg.raw;
    if (raw && typeof raw.content === 'string') return raw.content;
    return '';
}

/**
 * 引用关系 id —— 无稳定路径时返回 undefined。
 *
 * `refMsgIdx` / `msgIdx` 是历史索引，不是 messageId；
 * `message_scene.ext` 里也无 reply id。保守返回 undefined，
 * 不强塞脏数据。
 */
function extractReplyToId(msg: QQInboundMessage): string | undefined {
    if (typeof msg.reply_to_message_id === 'string' && msg.reply_to_message_id.length > 0) {
        return msg.reply_to_message_id;
    }
    if (msg.quoted?.id) return msg.quoted.id;
    return undefined;
}

/**
 * 附件列表：顶层优先，`raw` 兜底。
 */
function extractAttachments(
    msg: QQInboundMessage,
): QQInboundMessage['attachments'] | undefined {
    if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        return msg.attachments;
    }
    const raw = msg.raw;
    if (raw && Array.isArray(raw.attachments) && raw.attachments.length > 0) {
        return raw.attachments;
    }
    return undefined;
}

function extractReplyTarget(msg: QQInboundMessage): unknown {
    if (msg.replyTarget !== undefined && msg.replyTarget !== null) {
        return msg.replyTarget;
    }
    const raw = msg.raw;
    if (raw && raw.replyTarget !== undefined && raw.replyTarget !== null) {
        return raw.replyTarget;
    }
    return undefined;
}

/**
 * 归一化结果。
 */
export interface NormalizedInbound {
    messageId: string;
    userId: string;
    userName?: string;
    text: string;
    kind: ChannelMessageKind;
    timestamp: number;
    /** 用于缓存回填的原始类型字符串。 */
    rawType: string;
    /** 可能的引用消息 id。 */
    replyToMessageId?: string;
    /** 附件列表（若有）。 */
    attachments?: QQInboundMessage['attachments'];
    /** SDK 注入的回复目标。 */
    replyTarget: unknown;
}

/**
 * 把 SDK 的 `msg` 归一到内部稳定形态。
 *
 * 纯函数，无副作用。所有路径按《SDK 实际归一化结构》字段名优先，
 * 协议层别名与 `raw` 兜底。`messageId` 或 `userId` 拿不到 → 返回 null。
 */
export function normalizeInbound(msg: QQInboundMessage): NormalizedInbound | null {
    const messageId = extractInboundId(msg);
    if (!messageId) return null;

    const { userId, userName } = extractSenderId(msg);
    if (!userId) return null;

    const rawTypeVal = extractMessageType(msg);
    const kind = normalizeMessageKind(rawTypeVal);
    const rawTypeStr =
        typeof rawTypeVal === 'string'
            ? rawTypeVal
            : rawTypeVal === undefined
                ? 'text'
                : String(rawTypeVal);

    return {
        messageId,
        userId,
        ...(userName ? { userName } : {}),
        text: extractContentText(msg),
        kind,
        timestamp: normalizeTimestamp(msg.timestamp),
        rawType: rawTypeStr,
        ...(extractReplyToId(msg)
            ? { replyToMessageId: extractReplyToId(msg) }
            : {}),
        ...(extractAttachments(msg)
            ? { attachments: extractAttachments(msg) }
            : {}),
        replyTarget: extractReplyTarget(msg),
    };
}
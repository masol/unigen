// packages/main/src/types/shared/channels.ts
/**
 * 通信通道的共享类型契约。
 *
 * ── 分层与「唯一真相」─────────────────────────────────────────────────
 *
 * **跨 orpc / IPC 边界**传递的结构（`ChannelType`、`ChannelRuntimeInfo`、
 * `ChannelIncomingEnvelope`、`ChannelOutgoingEnvelope` 等）在此文件以 zod
 * schema 定义，并用 `z.infer<typeof X>` 导出 TS 类型 —— 使运行时校验与静态
 * 类型**同源**，也让 `libs/channels/orpc.ts`、`libs/channels/rpc.ts` 等所有
 * 引用方共享唯一定义（不重复书写 `z.enum(['wechat'])` 之类的字面量）。
 *
 * **不跨 orpc 边界**的结构（持久化配置 `ChannelConfig`、纯 UI 视图
 * `ChannelView`、静态元信息 `ChannelMetadata`、通道内部事件 `ChannelEvent`、
 * 广播 payload 等）保持纯 TS 定义 —— 避免 zod 依赖渗透到不需要的地方，
 * 也避免「类型是 orpc 校验模型」的误导。
 *
 * 注：本文件因此引入 `zod` 作为运行时依赖（此前为零依赖）；仅
 * `types/shared` 从属于主/渲染进程共享层时有效。若将来分离出浏览器
 * 构建（无 Node globals），请保持本文件不引用任何 Node 全局对象
 * （见 `channelOutgoingMediaSchema.data` 的说明）。
 *
 * ── 与 Agent 的通信协议 ──────────────────────────────────────────────
 *
 * 每个已启动的通道维护一个消息交换目录（`agentDir`，默认
 * `<userData>/channels/<type>/agent`），Agent 通过它读入站、写出站：
 *
 *   <agentDir>/
 *   ├── inbox/                 ← 通道写入
 *   │   └── <messageId>.json   （= ChannelIncomingEnvelope）
 *   └── outbox/                ← Agent 写入，通道轮询
 *       ├── <replyId>.json     （= ChannelOutgoingEnvelope）
 *       └── dead/              ← 投递失败（保留证据，避免无限重试）
 *
 * 文件名为幂等键；通道只轮询 outbox，投递成功后删；inbox 清理由 Agent 负责。
 *
 * ────────────────────────────────────────────────────────────────────
 * 通道对外（→ manager）的统一事件类型为 `ChannelEvent`。通道是"翻译层"：
 * 把 SDK 的 push/poll 归一化为此类型的事件；manager 是"分流器"：根据
 * `event.kind` 决定广播 / 交给 messages 通道。
 * ────────────────────────────────────────────────────────────────────
 */

import { z } from 'zod';

// ── 单一真相：通道类型字面量集合 ────────────────────────────────────────

/**
 * 通道类型字面量集合（**唯一真相**）。
 *
 * 被以下三处派生消费，新增通道时只需在此数组追加字面量：
 *   1) `channelTypeSchema`（orpc 边界 zod 校验）；
 *   2) `store/channels.schema.ts` 的 JSON schema `enum`（electron-store 校验）；
 *   3) 其余 `CHANNEL_TYPES` 派生消费点。
 *
 * ⚠ 迁移提醒：`store/channels.schema.ts` 中的 `wechatChannelSchema` 是
 *   「单类型阶段」的占位形态（其 `type.enum` 直接派生于本列表 —— 现阶段
 *   等价于 `['wechat']`）。当本数组扩展为多类型时，需把 per-type schema
 *   的 `type.enum` 改回**各自窄 enum**，并改由
 *   `channelSchema = { oneOf: [wechatChannelSchema, ...] }` 处理全局聚合，
 *   避免 per-type schema 误收不相干类型。
 *
 * ⚠ `libs/channels/providers/index.ts` 的 `defaultProviders()` 注册列表仍需
 *   手动维护（每项是静态附带的 provider 引用，无法从字面量自动派生）。
 */
export const CHANNEL_TYPES = ['wechat'] as const;

/**
 * ChannelType zod schema —— 从 `CHANNEL_TYPES` 派生。
 */
export const channelTypeSchema = z.enum(CHANNEL_TYPES);
export type ChannelType = z.infer<typeof channelTypeSchema>;

// ── zod schema（跨 orpc / IPC 边界） ─────────────────────────────────────

export const channelStatusKindSchema = z.enum([
    'stopped',
    'starting',
    'running',
    'error',
]);
export type ChannelStatusKind = z.infer<typeof channelStatusKindSchema>;

export const channelMessageKindSchema = z.enum([
    'text',
    'image',
    'voice',
    'file',
    'video',
]);
export type ChannelMessageKind = z.infer<typeof channelMessageKindSchema>;

export const channelOutgoingMediaKindSchema = z.enum([
    'image',
    'file',
    'video',
]);
export type ChannelOutgoingMediaKind = z.infer<
    typeof channelOutgoingMediaKindSchema
>;

/**
 * 通道运行时快照 —— 通过 `getRuntime` / `listRuntimes` 经 orpc 返回客户端。
 */
export const channelRuntimeInfoSchema = z.object({
    type: channelTypeSchema,
    status: channelStatusKindSchema,
    authenticated: z.boolean(),
    accountId: z.string().optional(),
    error: z.string().optional(),
    startedAt: z.number().optional(),
    lastMessageAt: z.number().optional(),
    agentDir: z.string(),
});
export type ChannelRuntimeInfo = z.infer<typeof channelRuntimeInfoSchema>;

/**
 * 入站消息信封 —— 通过 `getRecentMessages` 返回，或落盘到 `inbox/`。
 */
export const channelIncomingEnvelopeSchema = z.object({
    id: z.string(),
    channelType: channelTypeSchema,
    userId: z.string(),
    userName: z.string().optional(),
    text: z.string(),
    type: channelMessageKindSchema,
    timestamp: z.number(),
    replyToMessageId: z.string().optional(),
});
export type ChannelIncomingEnvelope = z.infer<
    typeof channelIncomingEnvelopeSchema
>;

/**
 * 出站媒体载荷。
 *
 * `data` 同时支持 base64 字符串与 `Buffer`：
 *   - base64 字符串 —— JSON 友好，适合跨 IPC / orpc 序列化；
 *   - `Buffer`       —— 同进程直传，避免一次 base64 编解码。
 *
 * ⚠ 此处用 `z.custom<Buffer>()` 而非 `z.instanceof(Buffer)`：
 *   - `z.instanceof(Buffer)` 在模块加载时会求值 `Buffer` 全局对象，
 *     若 shared 被无 Node-globals 环境（浏览器构建）载入会抛
 *     `ReferenceError`；
 *   - `z.custom<Buffer>()` 只做类型层约束（`infer` → `Buffer`），运行时
 *     不做严格检查（本字段本就允许任意二进制载荷）。
 *
 * 通过 orpc 传递时优先使用 `string`（base64）形态 —— Node IPC /
 * 结构化克隆对 `Buffer` 的保留行为依赖通信栈实现，不可依赖。
 */
export const channelOutgoingMediaSchema = z.object({
    kind: channelOutgoingMediaKindSchema,
    data: z.union([z.string(), z.custom<Buffer>()]).optional(),
    url: z.string().optional(),
    fileName: z.string().optional(),
    caption: z.string().optional(),
});
export type ChannelOutgoingMedia = z.infer<typeof channelOutgoingMediaSchema>;

/**
 * 出站消息信封 —— 通过 `send` 经 orpc 传入，或落盘到 `outbox/`。
 */
export const channelOutgoingEnvelopeSchema = z.object({
    id: z.string(),
    channelType: channelTypeSchema.optional(),
    userId: z.string(),
    text: z.string().optional(),
    media: channelOutgoingMediaSchema.optional(),
    replyToMessageId: z.string().optional(),
});
export type ChannelOutgoingEnvelope = z.infer<
    typeof channelOutgoingEnvelopeSchema
>;

// ── 纯 TS 类型（不跨 orpc / IPC 边界） ──────────────────────────────────────

/**
 * 登录方式字面量（供 `IChannel.getLoginMethod()` 与 `ChannelMetadata`
 * 使用）。仅在同进程 API 内传递，**不**经 orpc 边界 —— 保持纯 TS。
 */
export type ChannelLoginMethod = 'qr' | 'oauth' | 'token' | 'none';

// ── 持久化配置 ────────────────────────────────────────────────────────────

export interface ChannelConfig {
    type: ChannelType;
    enabled: boolean;
    /**
     * Agent 与通道交换消息的目录。
     * 缺省（undefined）时由 Manager 推导为 `<userData>/channels/<type>/agent`。
     * 用户**显式设置非默认值时才落盘**。
     */
    agentDir?: string;
}

// ── 静态元信息 ────────────────────────────────────────────────────────────

export interface ChannelMetadata {
    type: ChannelType;
    name: string;
    icon: string;
    loginMethod: ChannelLoginMethod;
    description?: string;
}

// ── 客户端聚合视图 ────────────────────────────────────────────────────────

export interface ChannelView extends ChannelMetadata {
    enabled: boolean;
    agentDir: string;

    status: ChannelStatusKind;
    authenticated: boolean;
    accountId?: string;
    error?: string;
    startedAt?: number;
    lastMessageAt?: number;
}

// ── 广播事件 payload（走 webContents.send，不经 orpc） ─────────────────────

export interface ChannelConfigEvent {
    type: ChannelType;
    action: 'enabled' | 'disabled' | 'updated';
}

export interface ChannelQrEvent {
    type: ChannelType;
    url: string;
}

export interface ChannelLoginEvent {
    type: ChannelType;
    state: 'qr' | 'scanned' | 'expired' | 'need-code' | 'authenticated';
    retry?: boolean;
}

export interface ChannelErrorEvent {
    type: ChannelType;
    error: string;
}

// ── 通道内部事件（通道 → manager，同进程 sink，不经 orpc） ─────────────────

export type ChannelEvent =
    | { kind: 'status'; runtime: ChannelRuntimeInfo }
    | { kind: 'qr'; url: string }
    | {
        kind: 'login';
        state: 'qr' | 'scanned' | 'expired' | 'need-code' | 'authenticated';
        retry?: boolean;
    }
    | { kind: 'message'; envelope: ChannelIncomingEnvelope }
    | { kind: 'error'; error: string };
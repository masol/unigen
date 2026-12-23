// packages/main/src/types/shared/channels.ts
/**
 * 通信通道的共享类型契约。
 *
 * ── 关键语义（v7）────────────────────────────────────────────────────
 *
 * 曾用名：`ChannelConfig.authenticated`（已废弃）
 * 现用名：`ChannelConfig.linked`
 *
 * "linked" = **曾经成功完成过一次关联** → 通道存储目录里有可用凭据。
 *         它是**持久化事实**；即使凭据过期、会话中断、通道停止，
 *         `linked` 仍保持 true —— 下次应用启动时 `startAllEligible`
 *         仍会尝试拉起（凭据恢复会话 / 触发 SDK 刷新）。
 *
 * "loggedIn" = **当前运行时是否真正在会话中**（volatile，仅存在于
 *          `ChannelRuntimeInfo` 里）。取决于 SDK 会话是否存活，凭据
 *          过期时是 false。**绝不**持久化。
 *
 * 用户在「关联中途按取消」的场景：
 *   - `linked` 已为 true → 取消不等于「从来未关联」，只是放弃当前这次
 *     额外扫码；`cancelLogin` **只停 bot**，不重写 `linked`，也不隐式 `start`；
 *   - 用户想恢复旧会话 → 在卡片上手动操作（或下次启动 `init()` 自动拉起）。
 *
 * 业务侧禁止主动置 `linked = false`：只有在「用户显式解除关联」
 * （未来功能）时，才由 UI 触发 `unlink` 过程写 false。
 *
 * ⚠ 例外：`credentials-missing` 事件（凭据被磁盘清空）——
 *   见 `ChannelEvent` 的 `credentials-missing` 分支。此时 `linked=true`
 *   已经与磁盘实际不符（SDK 在 `session:expired` 后会主动清 storageDir），
 *   写回 `linked=false` 是纠正事实、而非"业务侧凭主观判断"篡改。
 *
 * ── 与 Agent 的通信协议 ──────────────────────────────────────────────
 *
 * 每个通道的 message 交换目录（不依赖用户配置的 `ChannelConfig.agentDir`）：
 *
 *   <userData>/channels/<type>/agent/
 *   ├── inbox/                 ← 通道写入
 *   │   └── <messageId>.json   （= ChannelIncomingEnvelope）
 *   └── outbox/                ← Agent 写入，通道轮询
 *       ├── <replyId>.json     （= ChannelOutgoingEnvelope）
 *       └── dead/              ← 投递失败（保留证据，避免无限重试）
 */

import { z } from 'zod';

// ── zod schema（跨 orpc / IPC 边界） ─────────────────────────────────────

/**
 * 通道类型字面量集合（**唯一真相**）。
 *
 * v12：新增 `'qq'`（QQ 机器人）。
 */
export const CHANNEL_TYPES = ['wechat', 'larksuite', 'dingtalk', 'qq'] as const;

export const channelTypeSchema = z.enum(CHANNEL_TYPES);
export type ChannelType = z.infer<typeof channelTypeSchema>;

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
 * 通道运行时快照。
 *
 * `loggedIn` 与持久化 `ChannelConfig.linked` **语义不同**：
 *   - `linked` = 有凭据（持久）。
 *   - `loggedIn` = 会话活着（易失）；凭据过期时为 false。
 * 业务判断「当前能不能发消息」用 `loggedIn`；
 * 判断「要不要在应用启动时尝试拉起」用 `linked`。
 */
export const channelRuntimeInfoSchema = z.object({
    type: channelTypeSchema,
    status: channelStatusKindSchema,
    /** 当前是否在有效会话中。易失。 */
    loggedIn: z.boolean(),
    accountId: z.string().optional(),
    error: z.string().optional(),
    startedAt: z.number().optional(),
    lastMessageAt: z.number().optional(),
});
export type ChannelRuntimeInfo = z.infer<typeof channelRuntimeInfoSchema>;

export const channelIncomingEnvelopeSchema = z.object({
    id: z.string(),
    channelType: channelTypeSchema,
    userId: z.string(),
    userName: z.string().optional(),
    text: z.string(),
    type: channelMessageKindSchema,
    timestamp: z.number(),
    replyToMessageId: z.string().optional(),
    /**
     * 通道已落盘的二进制附件绝对路径列表。
     *
     * 文本消息不落盘，因此通常为空；图片 / 文件 / 语音 / 视频等
     * 二进制消息由通道保存到磁盘后，将全路径附在这里，供业务侧
     * 通过 `sendmessage` 透传给项目。
     */
    files: z.array(z.string()).optional(),
});
export type ChannelIncomingEnvelope = z.infer<
    typeof channelIncomingEnvelopeSchema
>;

export const channelOutgoingMediaSchema = z.object({
    kind: channelOutgoingMediaKindSchema,
    data: z.union([z.string(), z.custom<Buffer>()]).optional(),
    url: z.string().optional(),
    fileName: z.string().optional(),
    caption: z.string().optional(),
});
export type ChannelOutgoingMedia = z.infer<typeof channelOutgoingMediaSchema>;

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

// ── 纯 TS 类型 ──────────────────────────────────────────────────────────

export type ChannelLoginMethod = 'qr' | 'oauth' | 'token' | 'none';

// ── 持久化配置 ──────────────────────────────────────────────────────────

/**
 * 通道持久化配置。
 *
 * ⚠ `linked` 语义见文件顶部；**不要**把它当作「当前运行时是否登录」。
 *   业务侧禁止主动置 `linked = false`（除用户显式解除关联之外）。
 */
export interface ChannelConfig {
    type: ChannelType;
    /** 是否曾经成功关联过（凭据已落盘）。持久化事实，不是运行时状态。 */
    linked: boolean;
    /** 业务侧绑定的项目目录；通道透明。 */
    agentDir?: string;
}

// ── 静态元信息 ──────────────────────────────────────────────────────────

export interface ChannelMetadata {
    type: ChannelType;
    name: string;
    icon: string;
    loginMethod: ChannelLoginMethod;
    description?: string;
}

// ── 客户端聚合视图 ──────────────────────────────────────────────────────

export interface ChannelView extends ChannelMetadata {
    linked: boolean;
    loggedIn: boolean;
    agentDir: string;

    status: ChannelStatusKind;
    accountId?: string;
    error?: string;
    startedAt?: number;
    lastMessageAt?: number;
}

// ── 广播事件 payload ────────────────────────────────────────────────────

export interface ChannelConfigEvent {
    type: ChannelType;
    action: 'updated' | 'linked' | 'unlinked' | 'agentDirChanged';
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

// ── 通道内部事件 ────────────────────────────────────────────────────────

export type ChannelEvent =
    | { kind: 'status'; runtime: ChannelRuntimeInfo }
    | { kind: 'qr'; url: string }
    | {
        kind: 'login';
        state:
        | 'qr'
        | 'scanned'
        | 'expired'
        | 'need-code'
        | 'authenticated';
        retry?: boolean;
    }
    | { kind: 'error'; error: string }
    /**
     * 凭据已丢失（storageDir 空）——由 channel 在 `start()` 时检测到
     * 并派发。
     *
     * 场景：SDK 在 `session:expired` 时主动清空 storageDir（微信 SDK 的
     * 内置自愈行为）。此时持久的 `linked=true` 已经与磁盘实际不符。
     *
     * event 层处理：
     *   1) `linked=false` 写回 config（**保留 agentDir**）；
     *   2) 广播 `channel:error`，提示用户"重新扫码关联"。
     *
     * 语义：这是「凭据被磁盘清空」这一**事实**的纠正信号，不是
     *   业务侧主观把 `linked` 置 false。除"用户显式解除关联"外，
     *   这是唯一会写 `linked=false` 的合法路径。
     */
    | { kind: 'credentials-missing'; reason?: string };
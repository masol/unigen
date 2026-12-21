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
 * 每个通道的 message 交换目录（不依赖用户配置的 `ChannelConfig.agentDir`）：
 *
 *   <userData>/channels/<type>/agent/
 *   ├── inbox/                 ← 通道写入
 *   │   └── <messageId>.json   （= ChannelIncomingEnvelope）
 *   └── outbox/                ← Agent 写入，通道轮询
 *       ├── <replyId>.json     （= ChannelOutgoingEnvelope）
 *       └── dead/              ← 投递失败（保留证据，避免无限重试）
 *
 * 文件名为幂等键；通道只轮询 outbox，投递成功后删；inbox 清理由 Agent 负责。
 *
 * ⚠ 注意：`ChannelConfig.agentDir` 是**业务侧**的配置（"绑定到哪个用户项目"），
 * 与通道自身 message 交换目录**无关** —— 通道只用自己 type 目录下的路径
 * （`channelAgentDir(type)` / `channelStorageDir(type)`），不对 `agentDir`
 * 做任何结构假设。
 *
 * ────────────────────────────────────────────────────────────────────
 * 通道对外（→ 业务层）的事件统一由两个 dispatch 入口接收，不再经过 Manager 转发：
 *   - `dispatchMessage(type, envelope)`（`messages/index.ts`）：入站消息业务；
 *   - `dispatchEvent(type, event)`（`event/index.ts`）：status / qr / login / error
 *     等控制事件（广播 + 登录态持久化）。
 *
 * Manager 只承担 channel 实例的**池化与生命周期**（`ensureChannel/getChannel/
 * listChannels/start/stop/restart/init`），不再提供 send / getLoginQr /
 * notifyXxx 等转发 API —— 调用方（rpc / orpc）先用 `getChannel`/`ensureChannel`
 * 拿到 `IChannel`，再直接调用。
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
 *
 * 注（v5）：
 *   - `authenticated` 字段已移除；唯一能代表"是否曾经登录过"的真相是
 *     `ChannelConfig.authenticated`（持久化）。
 *   - `agentDir` 字段已移除；`agentDir` 是业务侧项目绑定值，与通道自身
 *     运行状态无关（见本文件头部的说明）。
 */
export const channelRuntimeInfoSchema = z.object({
    type: channelTypeSchema,
    status: channelStatusKindSchema,
    accountId: z.string().optional(),
    error: z.string().optional(),
    startedAt: z.number().optional(),
    lastMessageAt: z.number().optional(),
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
 * 登录方式字面量（供 `ChannelMetadata.loginMethod` 使用）。
 */
export type ChannelLoginMethod = 'qr' | 'oauth' | 'token' | 'none';

// ── 持久化配置 ────────────────────────────────────────────────────────────

/**
 * 通道持久化配置（**只记录非默认值**）。
 *
 * 语义：
 *   - **无 `enabled`**：不维护用户开关字段；
 *   - **有 `authenticated`**：表示**曾经登录过**；
 *   - 运行时是否启动，由 `authenticated === true` 决定；
 *   - **`agentDir` 仅是业务配置**（"我绑定到哪个用户项目"），通道本身**不**
 *     读取它来写入 inbox/outbox —— 通道对 `agentDir` 的结构不做任何假设，
 *     它只操作 `<userData>/channels/<type>/` 下的目录。
 */
export interface ChannelConfig {
    type: ChannelType;
    /**
     * 是否曾经登录过。由登录/注销事件驱动写入
     * （`event/index.ts` 的 `dispatchEvent` 内处理）。
     */
    authenticated: boolean;
    /**
     * 业务侧绑定的项目目录（语义由使用方定义，通道透明）。
     * 缺省时由业务侧自行决定展示逻辑。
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
    /** 持久化登录态（`ChannelConfig.authenticated`）。 */
    authenticated: boolean;
    /** 业务侧绑定的项目目录（`ChannelConfig.agentDir`）。 */
    agentDir: string;

    status: ChannelStatusKind;
    accountId?: string;
    error?: string;
    startedAt?: number;
    lastMessageAt?: number;
}

// ── 广播事件 payload（走 webContents.send，不经 orpc） ─────────────────────

export interface ChannelConfigEvent {
    type: ChannelType;
    action: 'updated' | 'authenticated' | 'unauthenticated' | 'agentDirChanged';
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

// ── 通道内部事件（通道 → 业务层，语义与广播 payload 一致） ─────────────────

/**
 * 通道控制事件 union —— 由 `event/index.ts::dispatchEvent` 统一消费。
 *
 * ⚠ 入站消息**不在**此 union 中，它通过 `messages/index.ts::dispatchMessage`
 *   单独入口分发。
 *
 *   | `kind`      | 通道调用 | 业务层动作 |
 *   |-------------|----------|------------|
 *   | `status`    | `dispatchEvent(type, { kind:'status', runtime })` | 广播 `channel:status` |
 *   | `qr`        | `dispatchEvent(type, { kind:'qr', url })`         | 广播 `channel:qr`    |
 *   | `login`     | `dispatchEvent(type, { kind:'login', state, retry? })` | 广播 + 持久化 `authenticated` |
 *   | `error`     | `dispatchEvent(type, { kind:'error', error })`    | 广播 `channel:error` |
 */
export type ChannelEvent =
    | { kind: 'status'; runtime: ChannelRuntimeInfo }
    | { kind: 'qr'; url: string }
    | {
        kind: 'login';
        state: 'qr' | 'scanned' | 'expired' | 'need-code' | 'authenticated';
        retry?: boolean;
    }
    | { kind: 'error'; error: string };
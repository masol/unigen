// packages/main/src/libs/channels/providers/qq/channel.ts
/**
 * QQ 通道主类。
 *
 * 本文件只保留「生命周期协调 / 入站装配 / 出站发送」的编排逻辑，
 * 其它职责已按高内聚原则拆分到同目录的兄弟模块：
 *
 *   - {@link ./types}      内部类型（QQCredentials / CachedMessage / QQInboundMessage）
 *   - {@link ./constants}  常量
 *   - {@link ./utils}      纯工具函数
 *   - {@link ./credentials} 凭据持久化
 *   - {@link ./qr-login}    扫码登录流程（QrLoginRunner 独立类）
 *
 * ── 生命周期语义（与飞书 / 微信 / 钉钉对齐）──────────────────
 *
 * 二维码 / 关联：
 *   由 `QrLoginRunner` 负责，走 `@tencent-connect/qqbot-connector` 的
 *   扫码流程。扫码成功后凭据落盘，通过 `onAuthenticated` 回调回到
 *   QQChannel 更新内存状态并广播 `login.authenticated`（由 `event/`
 *   写 `linked=true` + reconcile）。
 *
 * 会话存活（loggedIn）：
 *   使用 `@tencent-connect/qqbot-nodejs` 的 QQBot 建立 WebSocket 长连接。
 *     - `bot.on('ready')`  / `'resumed'` → loggedIn=true, status=running
 *     - `bot.on('disconnected')`：
 *          `willReconnect=true` → 保持 status=running（SDK 自动重连）
 *          `willReconnect=false` → status=error, loggedIn=false
 *     - `bot.on('error')` → SDK 语义是可恢复错误，只记录 + 广播
 *   与飞书 / 钉钉不同：本通道在 ready 之前 `loggedIn=false`（更严谨），
 *   `status=running` 仅表示「已发起连接」——由 SDK 自行维持重连。
 *
 * 入站消息：
 *   `bot.on('message', (ctx, msg))` → 结构化解包 → 二进制附件落盘到
 *   `<agentDir>/inbox/files/`（`inbox` 位于 `channelAgentDir` 下）→
 *   写 `inbox/<id>.json` → `dispatchMessage`。
 *
 * 出站消息：
 *   文本 `bot.sendText`；图片 / 视频 / 文件 `bot.sendImage / sendVideo /
 *   sendFile`。QQ 一条消息只能带一种形态（文本 or media），故**分条**发送。
 *
 * ⚠ 首次使用前置条件（**非代码可自动解决**）：
 *   1) 需要在 QQ 开放平台注册开发者账号（扫码流程已自动完成 App 创建）；
 *   2) 机器人需具备「收发消息」权限；沙箱环境需确认目标用户在可见范围内；
 *   3) QQ 的 C2C / 群聊 / 频道消息路由由 SDK 抽象为 `msg.replyTarget`，
 *      本实现**直接透传**，不做二次判断。
 */

import { channelAgentDir } from '$libs/utils/sys/dir.js';
import type {
    ChannelIncomingEnvelope,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelStatusKind
} from '$types/shared/channels.js';
import type { QQBot as QQBotType } from '@tencent-connect/qqbot-nodejs';
import Logger from 'electron-log/main.js';
import { ensureDir } from 'fs-extra';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BootstrapConfig, IChannel } from '../../api.js';
import { dispatchEvent } from '../../event/index.js';
import { dispatchMessage } from '../../messages/index.js';
import { DEFAULT_MESSAGE_CACHE_SIZE } from './constants.js';
import { loadCredentials } from './credentials.js';
import { QrLoginRunner } from './qr-login.js';
import type {
    CachedMessage,
    QQCredentials,
    QQInboundMessage,
} from './types.js';
import {
    hashString,
    type NormalizedInbound,
    normalizeInbound,
    pickExtension,
    pickKindFromMime
} from './utils.js';

export class QQChannel implements IChannel {
    readonly type = 'qq' as const;

    private readonly storageDir: string;
    private status: ChannelStatusKind = 'stopped';
    /** 易失：WebSocket 长连接 + token 是否就绪。与持久化 linked 无关。 */
    private loggedIn = false;
    private accountId?: string;
    private error?: string;
    private startedAt?: number;
    private lastMessageAt?: number;

    private bot: QQBotType | null = null;
    private credentials?: QQCredentials;

    private readonly messageCache = new Map<string, CachedMessage>();
    private readonly messageOrder: string[] = [];
    /** 正在处理的 messageId，防 SDK 重投导致的重复处理。 */
    private readonly inFlight = new Set<string>();

    /**
     * 扫码登录会话管理器。
     *
     * 持有所有「扫码流程」的易失状态（abort / qrStop / pendingUrl），
     * 把 `loginAbort / qrStop / pendingQrLogin / deviceFlowRunning`
     * 这些噪音从 QQChannel 里移出。
     */
    private readonly qrLogin: QrLoginRunner;

    constructor(bootstrap: BootstrapConfig) {
        this.storageDir = bootstrap.storageDir;

        // ⚠ 必须在 `this.storageDir` 赋值之后再构造 qrLogin。
        //   （class field initializer 在 constructor 体之前执行，
        //    如果写成字段初始化器会拿到 undefined 的 storageDir。）
        this.qrLogin = new QrLoginRunner(this.storageDir, {
            onQr: (url) => this.notifyQr(url),
            onExpired: () => this.notifyLogin('expired'),
            onAuthenticated: (creds) => {
                this.credentials = creds;
                this.accountId = creds.appId;
                this.notifyLogin('authenticated');
            },
            onError: (msg) => this.notifyError(msg),
        });
    }

    // ── 状态 ────────────────────────────────────────────────

    getRuntimeInfo(): ChannelRuntimeInfo {
        return {
            type: this.type,
            status: this.status,
            loggedIn: this.loggedIn,
            accountId: this.accountId,
            error: this.error,
            startedAt: this.startedAt,
            lastMessageAt: this.lastMessageAt,
        };
    }

    // ── 生命周期 ────────────────────────────────────────────

    async start(): Promise<void> {
        if (this.status === 'running' || this.status === 'starting') return;

        this.status = 'starting';
        this.loggedIn = false;
        this.error = undefined;
        this.emitStatus();

        try {
            const creds = this.credentials ?? (await loadCredentials(this.storageDir));
            if (!creds) {
                throw new Error('尚未关联 QQ 机器人凭据，请先完成扫码关联。');
            }
            this.credentials = creds;

            await ensureDir(channelAgentDir(this.type, 'inbox'));
            await ensureDir(channelAgentDir(this.type, 'outbox'));

            // ⚠ 动态 import：qqbot-nodejs 是 pure ESM，主进程在 CJS 构建
            //    环境下无法顶层 import；动态 import 可保证两种构建下都
            //    正常工作，且不产生静态 ESM 依赖。
            const { QQBot } = await import('@tencent-connect/qqbot-nodejs');

            const bot = new QQBot({
                appId: creds.appId,
                appSecret: creds.appSecret,
                logger: {
                    debug: (...args: unknown[]) =>
                        Logger.debug('[channels:qq:bot]', ...args),
                    info: (...args: unknown[]) =>
                        Logger.info('[channels:qq:bot]', ...args),
                    warn: (...args: unknown[]) =>
                        Logger.warn('[channels:qq:bot]', ...args),
                    error: (...args: unknown[]) =>
                        Logger.error('[channels:qq:bot]', ...args),
                },
            });
            this.bot = bot;
            this.attachBotListeners(bot);

            // 先置 running（SDK 内部 WebSocket 自动重连），再 fire-and-forget
            // 触发 start()。loggedIn 由 `ready` / `resumed` 事件回写。
            this.status = 'running';
            this.accountId = creds.appId;
            this.startedAt = Date.now();
            this.emitStatus();

            void bot
                .start()
                .then(() => {
                    // 正常 stop() 时此 Promise resolve；若 resolve 后仍
                    // 持有此实例，视为已退出。
                    if (this.bot !== bot) return;
                    this.status = 'stopped';
                    this.loggedIn = false;
                    this.emitStatus();
                })
                .catch((err: unknown) => {
                    if (this.bot !== bot) return;
                    const message =
                        err instanceof Error ? err.message : String(err);
                    Logger.error(
                        `[channels:qq] bot.start() 无法恢复，终止：${message}`,
                    );
                    this.status = 'error';
                    this.loggedIn = false;
                    this.error = message;
                    this.emitStatus();
                    this.notifyError(message);
                });
        } catch (e) {
            this.status = 'error';
            this.error = e instanceof Error ? e.message : String(e);
            this.emitStatus();
            throw e;
        }
    }

    async stop(): Promise<void> {
        // ⚠ 先无条件取消扫码流程，再判断 status。
        //
        //   背景：首次关联期间 `status` 仍是 `stopped`（`getLoginQr` 通过
        //   `startQrConnect` 只驱动扫码 SDK，不拉起 bot）。如果 stop()
        //   这里先 early return，用户点「取消」时 QR 轮询**不会被 abort**，
        //   connector 会一直跑到超时或用户扫码成功。这是原实现的 bug。
        //
        //   `qrLogin.cancel()` 在 idle 状态下是 no-op，安全。
        this.qrLogin.cancel();

        if (this.status === 'stopped') return;

        this.status = 'stopped';
        this.loggedIn = false;
        this.emitStatus();

        // 停 SDK（WebSocket + token）。
        const bot = this.bot;
        this.bot = null;
        if (bot) {
            try {
                bot.stop();
            } catch (e) {
                Logger.error(`[channels:qq] 停止 QQBot 出错：`, e);
            }
        }

        this.messageCache.clear();
        this.messageOrder.length = 0;
        this.inFlight.clear();

        this.accountId = undefined;
        this.emitStatus();
    }

    // ── 登录（扫码绑定） ────────────────────────────────────

    async getLoginQr(): Promise<string> {
        if (this.status === 'running' || this.status === 'starting') {
            throw new Error('当前会话运行中，请先停止通道再重新关联');
        }
        return this.qrLogin.start();
    }

    // ── Bot 事件 ────────────────────────────────────────────

    private attachBotListeners(bot: QQBotType): void {
        // 连接就绪 / 重建 → loggedIn = true
        bot.on('ready', () => {
            if (this.bot !== bot) return;
            this.loggedIn = true;
            this.status = 'running';
            this.startedAt = this.startedAt ?? Date.now();
            this.emitStatus();
            Logger.info('[channels:qq] ready');
        });

        bot.on('resumed', () => {
            if (this.bot !== bot) return;
            this.loggedIn = true;
            this.status = 'running';
            this.emitStatus();
            Logger.info('[channels:qq] resumed');
        });

        bot.on('disconnected', (info) => {
            if (this.bot !== bot) return;
            // SDK 默认无限重连；willReconnect=true 时保持 running，等待恢复。
            if (info?.willReconnect) {
                Logger.warn(
                    `[channels:qq] 连接断开 (code=${info.code})，SDK 将自动重连`,
                );
                return;
            }
            this.loggedIn = false;
            this.status = 'error';
            this.error = `连接已断开：${info?.code ?? 'unknown'}`;
            this.emitStatus();
            this.notifyError(this.error);
            Logger.error(`[channels:qq] 连接断开：${this.error}`);
        });

        bot.on('error', (err: unknown) => {
            if (this.bot !== bot) return;
            const msg = err instanceof Error ? err.message : String(err);
            // SDK 语义：可恢复错误不终止 start()；只记录 + 广播。
            Logger.error(`[channels:qq] 可恢复错误：${msg}`);
            this.notifyError(msg);
        });

        // 入站消息主入口。
        bot.on('message', (ctx, msg: QQInboundMessage) => {
            if (this.bot !== bot) return;
            // `msg` 是 SDK 解包后的统一视图；`ctx` 提供中间件注入（如 replyTarget）。
            void this.handleIncomingEvent(ctx, msg);
        });
    }

    // ── 入站 ────────────────────────────────────────────────

    private async handleIncomingEvent(
        ctx: unknown,
        msg: QQInboundMessage,
    ): Promise<void> {
        const normalized = normalizeInbound(msg);
        if (!normalized) {
            // 先打详细诊断，再走 ctx 兜底 / 给最终 warn
            // logInboundDiagnostics(ctx, msg);

            const fromCtx = tryNormalizeFromCtx(ctx);
            if (!fromCtx) {
                Logger.warn(
                    '[channels:qq] 入站消息缺少 id / senderId，忽略；' +
                    `msg keys=${safeKeys(msg)}；` +
                    `ctx keys=${safeKeys(ctx)}`,
                );
                return;
            }
            Logger.info(
                '[channels:qq] 入站消息首轮归一化失败，' +
                '已从 ctx 兜底恢复；' +
                `id=${fromCtx.messageId}`,
            );
            return this.processNormalizedInbound(ctx, fromCtx, msg);
        }

        return this.processNormalizedInbound(ctx, normalized, msg);
    }


    /**
     * 归一化成功后的真实处理（缓存、附件落盘、inbox 写盘、dispatch）。
     *
     * 与原实现语义一一对应，只是把"解析字段"从流程中剥离。
     */
    private async processNormalizedInbound(
        _ctx: unknown,
        normalized: NormalizedInbound,
        msg: QQInboundMessage,
    ): Promise<void> {
        const { messageId, userId, userName, kind, timestamp, rawType } =
            normalized;

        // 防 SDK 重投 / 并发处理。
        if (this.inFlight.has(messageId) || this.messageCache.has(messageId)) {
            Logger.debug(
                `[channels:qq] 重复消息 messageId=${messageId}，忽略`,
            );
            return;
        }

        this.inFlight.add(messageId);
        try {
            this.lastMessageAt = Date.now();

            let text = normalized.text;
            const files: string[] = [];

            // 附件下载：SDK 在 `msg.attachments` 提供 url（CDN 短期有效，
            // 收到消息后必须立即拉取）。只走 `attachments` 路径，不做
            // 二次结构推断——避免引入新的不稳定性。
            if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
                for (const att of msg.attachments) {
                    if (!att?.url) continue;
                    const local = await this.saveIncomingAttachment(
                        messageId,
                        att.url,
                        att.contentType,
                        att.filename,
                    );
                    if (local) files.push(local);
                    if (!text.trim()) {
                        // 纯附件消息：用占位文本补充 UI 语义。
                        const place = pickKindFromMime(att.contentType);
                        text =
                            place === 'image'
                                ? '[图片]'
                                : place === 'video'
                                    ? '[视频]'
                                    : place === 'voice'
                                        ? '[语音]'
                                        : att.filename
                                            ? `[文件: ${att.filename}]`
                                            : '[文件]';
                    }
                }
            }

            const envelope: ChannelIncomingEnvelope = {
                id: messageId,
                channelType: this.type,
                userId,
                ...(userName ? { userName } : {}),
                text,
                type: kind,
                timestamp,
                ...(msg.quoted?.id
                    ? { replyToMessageId: msg.quoted.id }
                    : msg.reply_to_message_id
                        ? { replyToMessageId: msg.reply_to_message_id }
                        : {}),
                ...(files.length > 0 ? { files } : {}),
            };

            // 缓存供 send() 与 getRecentMessages() 使用。
            this.messageCache.set(messageId, {
                messageId,
                userId,
                replyTarget: msg.replyTarget,
                messageType: rawType,
                timestamp,
                text,
                type: kind,
            });
            this.messageOrder.push(messageId);
            while (this.messageOrder.length > DEFAULT_MESSAGE_CACHE_SIZE) {
                const oldest = this.messageOrder.shift();
                if (oldest) this.messageCache.delete(oldest);
            }

            this.emitStatus();

            // 关键现场诊断（debug 级别，不打扰生产）。
            Logger.debug(
                `[channels:qq] 入站 id=${messageId} user=${userId} ` +
                `type=${rawType} kind=${kind} files=${files.length}`,
            );

            // 写 inbox JSON。
            try {
                const inboxDir = channelAgentDir(this.type, 'inbox');
                await ensureDir(inboxDir);
                const inboxPath = join(inboxDir, `${envelope.id}.json`);
                await writeFile(
                    inboxPath,
                    JSON.stringify(envelope, null, 2),
                    'utf8',
                );
            } catch (e) {
                Logger.warn(
                    `[channels:qq] 写 inbox JSON 失败 (msg=${messageId})：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
            }

            this.notifyMessage(envelope);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:qq] 处理入站消息失败 (msg=${messageId})：${message}`,
            );
            this.notifyError(message);
        } finally {
            this.inFlight.delete(messageId);
        }
    }

    /**
     * 下载并落盘单条附件，返回绝对路径；失败返回 null。
     *
     * 落盘策略与飞书 / 微信一致：`<agentDir>/inbox/files/<messageId>-<hash><ext>`。
     * 使用原始 URL 拉取（QQ 消息附件的 CDN URL 签发后短期有效，本步骤必须
     * 在收到消息后立即执行）。
     */
    private async saveIncomingAttachment(
        messageId: string,
        url: string,
        contentType: string | undefined,
        fileName: string | undefined,
    ): Promise<string | null> {
        try {
            const resp = await fetch(url);
            if (!resp.ok) {
                Logger.warn(
                    `[channels:qq] 下载附件失败 status=${resp.status} url=${url}`,
                );
                return null;
            }
            const arr = await resp.arrayBuffer();
            const buf = Buffer.from(arr);
            if (buf.length === 0) return null;

            const kind = pickKindFromMime(contentType);
            const ext = pickExtension(fileName, kind);
            const dir = channelAgentDir(this.type, 'inbox', 'files');
            await ensureDir(dir);
            // 用 messageId + 短哈希，避免同消息多附件重名。
            const suffix = Math.abs(
                hashString(url) % 0xffffffff,
            ).toString(36);
            const filePath = join(dir, `${messageId}-${suffix}${ext}`);
            await writeFile(filePath, buf);
            return filePath;
        } catch (e) {
            Logger.warn(
                `[channels:qq] 保存附件失败 (msg=${messageId})：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            return null;
        }
    }

    // ── 消息缓存查询 ────────────────────────────────────────

    getRecentMessages(): ChannelIncomingEnvelope[] {
        const out: ChannelIncomingEnvelope[] = [];
        for (const id of this.messageOrder) {
            const m = this.messageCache.get(id);
            if (!m) continue;
            out.push({
                id: m.messageId,
                channelType: this.type,
                userId: m.userId,
                text: m.text,
                type: m.type,
                timestamp: m.timestamp,
            });
        }
        return out;
    }

    // ── 出站 ────────────────────────────────────────────────

    async send(envelope: ChannelOutgoingEnvelope): Promise<void> {
        const bot = this.bot;
        if (!bot) throw new Error('通道未运行');

        const target = this.resolveSendTarget(envelope);
        if (!target) {
            throw new Error(
                `找不到回复目标会话（userId=${envelope.userId}）`,
            );
        }
        if (!target.replyTarget) {
            throw new Error(
                `目标消息缺少 replyTarget（messageId=${target.messageId}）`,
            );
        }

        if (typeof envelope.text === 'string' && envelope.text.length > 0) {
            await bot.sendText(
                target.replyTarget as Parameters<typeof bot.sendText>[0],
                envelope.text,
            );
        }

        if (envelope.media) {
            await this.sendMedia(bot, target.replyTarget, envelope.media);
        }
    }

    private resolveSendTarget(
        envelope: ChannelOutgoingEnvelope,
    ): CachedMessage | null {
        if (envelope.replyToMessageId) {
            const m = this.messageCache.get(envelope.replyToMessageId);
            if (m) return m;
            return null;
        }
        // 无 replyToMessageId：按 userId 找最近一条入站消息。
        for (let i = this.messageOrder.length - 1; i >= 0; i--) {
            const m = this.messageCache.get(this.messageOrder[i]);
            if (m && m.userId === envelope.userId) {
                return m;
            }
        }
        return null;
    }

    private async sendMedia(
        bot: QQBotType,
        replyTarget: unknown,
        media: NonNullable<ChannelOutgoingEnvelope['media']>,
    ): Promise<void> {
        const target = replyTarget as Parameters<typeof bot.sendImage>[0];
        const source = await this.buildMediaSource(media);
        if (!source) {
            Logger.warn('[channels:qq] media 无有效来源，跳过');
            return;
        }

        switch (media.kind) {
            case 'image':
                await bot.sendImage(target, source);
                return;
            case 'video':
                await bot.sendVideo(target, source);
                return;
            case 'file':
            default:
                await bot.sendFile(
                    target,
                    source,
                    media.fileName
                        ? { fileName: media.fileName }
                        : undefined,
                );
                return;
        }
    }

    /**
     * 把 envelope.media 归一为 SDK 能接受的来源形式。
     *
     * SDK 的 `sendImage / sendVideo / sendFile` 第二参签名固定为：
     *   `{ url?: string; buffer?: Buffer; localPath?: string }`
     * （不接受裸字符串，`string` 只有在 `sendMedia` 高层入口才被接受）。
     * 因此：
     *   - `media.data`（Buffer 或 base64）→ `{ buffer }`
     *   - `media.url`（http(s)）→ `{ url }`
     */
    private async buildMediaSource(
        media: NonNullable<ChannelOutgoingEnvelope['media']>,
    ): Promise<{
        url?: string;
        buffer?: Buffer;
        localPath?: string;
    } | null> {
        if (media.data !== undefined) {
            if (typeof media.data === 'string') {
                return { buffer: Buffer.from(media.data, 'base64') };
            }
            return { buffer: media.data };
        }
        if (media.url) {
            return { url: media.url };
        }
        return null;
    }

    // ── 命令 ────────────────────────────────────────────────

    async handleCommand(
        command: string,
        payload?: unknown,
    ): Promise<unknown> {
        switch (command) {
            case 'status':
                return this.getRuntimeInfo();
            case 'send':
                return this.send(payload as ChannelOutgoingEnvelope);
            default:
                throw new Error(`[channels:qq] 未知命令：${command}`);
        }
    }

    // ── 事件上报 ────────────────────────────────────────────

    private emitStatus(): void {
        void dispatchEvent(this.type, {
            kind: 'status',
            runtime: this.getRuntimeInfo(),
        });
    }

    private notifyQr(url: string): void {
        void dispatchEvent(this.type, { kind: 'qr', url });
    }

    private notifyLogin(
        state:
            | 'qr'
            | 'scanned'
            | 'expired'
            | 'need-code'
            | 'authenticated',
        retry?: boolean,
    ): void {
        void dispatchEvent(this.type, { kind: 'login', state, retry });
    }

    private notifyMessage(envelope: ChannelIncomingEnvelope): void {
        void dispatchMessage(this.type, envelope);
    }

    private notifyError(message: string): void {
        void dispatchEvent(this.type, { kind: 'error', error: message });
    }
}


// ── 模块内辅助函数（放文件末尾，class 外部）────────────────────────────

/**
 * 安全地列出对象的 key 名（用于诊断日志）。遇到 null / 非对象返回 `'<n/a>'`。
 */
function safeKeys(v: unknown): string {
    if (!v || typeof v !== 'object') return '<n/a>';
    try {
        return Object.keys(v as Record<string, unknown>).join(',');
    } catch {
        return '<unserializable>';
    }
}

/**
 * 从 `ctx` 里尝试抽取原始 payload 并二次归一化。
 *
 * `qqbot-nodejs` 是 Koa-style 中间件，`ctx` 依中间件不同可能带：
 *   - `ctx.raw` / `ctx.event` / `ctx.message`
 * 这是一个**猜测性**兜底——但只要它**只在 `msg` 归一化完全失败后**
 * 才会触发，就不会影响现有正确路径。命中即按入站消息结构再归一化
 * 一次；不命中返回 null。
 *
 * ⚠ 之所以把这段隔离到单独函数：如果未来确认 SDK 把数据塞在了
 * 别的属性（如 `ctx.payload`），修改点集中于此。
 */
function tryNormalizeFromCtx(ctx: unknown): NormalizedInbound | null {
    if (!ctx || typeof ctx !== 'object') return null;
    const c = ctx as Record<string, unknown>;

    const candidates: unknown[] = [c.raw, c.event, c.message];
    for (const cand of candidates) {
        if (!cand || typeof cand !== 'object') continue;
        const n = normalizeInbound(cand as QQInboundMessage);
        if (n) return n;
    }
    return null;
}


// /**
//  * 安全地把任意值描述成一行可读字符串，用于诊断日志。
//  *
//  * 特点：
//  *   - 不抛错（任何情况都返回字符串）；
//  *   - string 会显式标长度，防止空串 / 长 base64 混淆；
//  *   - object 先给 keys，短对象额外给 JSON 预览（<=300 字符）；
//  *   - 循环引用 / BigInt 等忽略 JSON 预览，只保留 keys。
//  */
// function describeValue(v: unknown): string {
//     if (v === null) return 'null';
//     if (v === undefined) return 'undefined';
//     const t = typeof v;
//     if (t === 'string') {
//         const s = v as string;
//         const preview = s.length > 200 ? `${s.slice(0, 200)}...` : s;
//         return `string(len=${s.length})=${JSON.stringify(preview)}`;
//     }
//     if (t === 'number' || t === 'boolean') return `${t}=${String(v)}`;
//     if (t === 'object') {
//         try {
//             const obj = v as Record<string, unknown>;
//             const keys = Object.keys(obj);
//             let jsonPreview = '';
//             try {
//                 const json = JSON.stringify(v);
//                 if (json && json.length <= 300) jsonPreview = ` json=${json}`;
//             } catch {
//                 /* circular / BigInt */
//             }
//             return `object{${keys.slice(0, 20).join(',')}}${jsonPreview}`;
//         } catch {
//             return 'object(unserializable)';
//         }
//     }
//     return `${t}=${String(v)}`;
// }

// /**
//  * 归一化失败时的详细诊断。
//  *
//  * 目的：查明为什么 `normalizeInbound(msg)` 返回 null —— 是 `messageId`
//  * 缺失还是 `userId` 缺失，以及 SDK 实际把值放在哪条路径上（顶层 / author
//  * / raw / replyTarget）。
//  *
//  * 只在失败路径触发，不影响正常收发性能。
//  */
// function logInboundDiagnostics(ctx: unknown, msg: QQInboundMessage): void {
//     const rawUnknown = msg.raw as unknown;
//     const rawObj =
//         rawUnknown && typeof rawUnknown === 'object'
//             ? (rawUnknown as Record<string, unknown>)
//             : undefined;
//     const rawAuthor = rawObj?.author as Record<string, unknown> | undefined;

//     const ctxObj =
//         ctx && typeof ctx === 'object'
//             ? (ctx as Record<string, unknown>)
//             : undefined;
//     const ctxMessage = ctxObj?.message;
//     const ctxMessageObj =
//         ctxMessage && typeof ctxMessage === 'object'
//             ? (ctxMessage as Record<string, unknown>)
//             : undefined;

//     const rawMsg = msg as unknown as Record<string, unknown>;

//     const diag: Record<string, string> = {
//         'msg keys': safeKeys(msg),
//         'msg.messageId': describeValue(msg.messageId),
//         'msg.senderId': describeValue(msg.senderId),
//         'msg.id': describeValue(rawMsg.id),
//         'msg.message_id': describeValue(rawMsg.message_id),
//         'msg.sender_id': describeValue(rawMsg.sender_id),
//         'msg.author': describeValue(msg.author),
//         'msg.author.id': describeValue(msg.author?.id),
//         'msg.author.user_openid': describeValue(msg.author?.user_openid),
//         'msg.author.union_openid': describeValue(msg.author?.union_openid),
//         'msg.author.username': describeValue(msg.author?.username),
//         'msg.raw typeof': typeof rawUnknown,
//         'msg.raw keys': rawObj ? safeKeys(rawObj) : '<n/a>',
//         'msg.raw.id': describeValue(rawObj?.id),
//         'msg.raw.messageId': describeValue(rawObj?.messageId),
//         'msg.raw.message_id': describeValue(rawObj?.message_id),
//         'msg.raw.author keys': rawAuthor ? safeKeys(rawAuthor) : '<n/a>',
//         'msg.raw.author.id': describeValue(rawAuthor?.id),
//         'msg.raw.author.user_openid': describeValue(rawAuthor?.user_openid),
//         'msg.raw.author.union_openid': describeValue(rawAuthor?.union_openid),
//         'msg.replyTarget': describeValue(msg.replyTarget),
//         'msg.msgType': describeValue(msg.msgType),
//         'msg.rawEventType': describeValue(msg.rawEventType),
//         'msg.kind': describeValue(msg.kind),
//         'msg.content': describeValue(msg.content),
//         'msg.timestamp': describeValue(msg.timestamp),
//         'ctx.message typeof': typeof ctxMessage,
//         'ctx.message keys': ctxMessageObj ? safeKeys(ctxMessageObj) : '<n/a>',
//     };

//     Logger.debug(
//         '[channels:qq] 入站消息归一化失败 - 诊断：\n' +
//         JSON.stringify(diag, null, 2),
//     );
// }
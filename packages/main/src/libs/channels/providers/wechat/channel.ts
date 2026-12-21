// packages/main/src/libs/channels/providers/wechat/channel.ts
/**
 * 微信通道实现（基于 `@wechatbot/wechatbot`）—— v2。
 *
 * 核心变化：
 *   - 通道不再持有任何外部 `onMessage` 回调集合；
 *   - 所有对外事件（状态、登录、消息、错误）都通过构造时传入的
 *     `ChannelSink` 以 `ChannelEvent` 形式 emit；
 *   - 通道自身职责只做三件事：
 *       a) 把 SDK 事件翻译为 `ChannelEvent`；
 *       b) 管理入站消息缓存（用于引用回复）与 `inbox` 落盘（可选）；
 *       c) 轮询 `outbox` 目录，发送（**出站**轮询）。
 *
 *   「消息事件」的『事件 vs 轮询』：
 *     - 入站（receive）：SDK 自身提供 push 事件（`onMessage`），
 *       通道将其翻译为 `ChannelEvent.kind = 'message'` emit。**无需轮询**。
 *     - 出站（send）：无 SDK 推送通知；`outbox` 是通过轮询感知的。
 *       本类保留 outbox 轮询（1s），因为这是协议约定而非事件源。
 *
 * 凭据与存储：
 *   - 由 SDK 的 `storage: 'file'` 写入 `storageDir`（Manager 注入）。
 *
 * ── 状态机 ──────────────────────────────────────────────────────────
 *   stopped ──start()──▶ starting ──(bot.run)──▶ running ──(stop)──▶ stopped
 *                        │
 *                        └─(bot.run 失败)─▶ error
 *
 * `authenticated` 独立布尔量，与 status 解耦。
 */

import type {
    ChannelEvent,
    ChannelIncomingEnvelope,
    ChannelLoginMethod,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelStatusKind,
} from '$types/shared/channels.js';
import { WeChatBot, type IncomingMessage } from '@wechatbot/wechatbot';
import Logger from 'electron-log/main.js';
import {
    ensureDir,
    remove,
} from 'fs-extra';
import { randomUUID } from 'node:crypto';
import {
    mkdir,
    readdir,
    readFile,
    rename,
    writeFile
} from "node:fs/promises";
import { join } from 'node:path';
import type { BootstrapConfig, ChannelSink, IChannel } from '../../api.js';
import { UnigenBotAgent } from '../utils.js';

const OUTBOX_POLL_INTERVAL_MS = 1000;
const VERIFY_CODE_TIMEOUT_MS = 120_000;
const QR_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_MESSAGE_CACHE_SIZE = 1000;

interface PendingInput {
    resolve: (value: string) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

export class WeChatChannel implements IChannel {
    readonly type = 'wechat' as const;

    private readonly name: string;
    private readonly agentDir: string;
    private readonly storageDir: string;
    private readonly sink: ChannelSink;

    private status: ChannelStatusKind = 'stopped';
    private authenticated = false;
    private accountId?: string;
    private error?: string;
    private startedAt?: number;
    private lastMessageAt?: number;

    private bot: WeChatBot | null = null;
    private outboxTimer: NodeJS.Timeout | null = null;
    private outboxProcessing = false;

    private readonly messageCache = new Map<string, IncomingMessage>();
    private readonly messageOrder: string[] = [];
    private readonly pendingInputs = new Map<string, PendingInput>();

    private lastQrUrl?: string;
    private qrWaiters: Array<{
        resolve: (url: string) => void;
        reject: (err: Error) => void;
        timer: NodeJS.Timeout;
    }> = [];

    constructor(bootstrap: BootstrapConfig, sink: ChannelSink) {
        this.name = bootstrap.name;
        this.agentDir = bootstrap.agentDir;
        this.storageDir = bootstrap.storageDir;
        this.sink = sink;
    }

    // ── 状态 ────────────────────────────────────────────────

    getRuntimeInfo(): ChannelRuntimeInfo {
        return {
            type: this.type,
            status: this.status,
            authenticated: this.authenticated,
            accountId: this.accountId,
            error: this.error,
            startedAt: this.startedAt,
            lastMessageAt: this.lastMessageAt,
            agentDir: this.agentDir,
        };
    }

    getLoginMethod(): ChannelLoginMethod {
        return 'qr';
    }

    // ── 生命周期 ────────────────────────────────────────────

    async start(): Promise<void> {
        if (this.status === 'running' || this.status === 'starting') {
            return;
        }

        this.status = 'starting';
        this.error = undefined;
        this.emitStatus();

        try {
            await ensureDir(join(this.agentDir, 'inbox'));
            await ensureDir(join(this.agentDir, 'outbox'));
            await mkdir(this.storageDir, { recursive: true });

            const bot = new WeChatBot({
                storage: 'file',
                storageDir: this.storageDir,
                logLevel: 'info',
                autoRelogin: true,
                botAgent: UnigenBotAgent,
                messageCacheSize: DEFAULT_MESSAGE_CACHE_SIZE,
                loginCallbacks: this.buildLoginCallbacks(),
            });
            this.bot = bot;
            this.attachBotListeners(bot);

            void bot
                .run()
                .then(() => {
                    this.status = 'running';
                    this.startedAt = Date.now();
                    this.emitStatus();
                    this.startOutboxPolling();
                })
                .catch((e: unknown) => {
                    this.status = 'error';
                    this.error = e instanceof Error ? e.message : String(e);
                    this.emitStatus();
                    Logger.error(
                        `[channels:wechat:${this.type}] run() 失败：`,
                        e,
                    );
                });
        } catch (e) {
            this.status = 'error';
            this.error = e instanceof Error ? e.message : String(e);
            this.emitStatus();
            throw e;
        }
    }

    async stop(): Promise<void> {
        if (this.status === 'stopped') return;

        this.status = 'stopped';
        this.emitStatus();

        this.clearQrWaiters(new Error('通道已停止'));
        if (this.outboxTimer) {
            clearInterval(this.outboxTimer);
            this.outboxTimer = null;
        }
        for (const [, pending] of this.pendingInputs) {
            clearTimeout(pending.timer);
            pending.reject(new Error('通道已停止'));
        }
        this.pendingInputs.clear();
        this.messageCache.clear();
        this.messageOrder.length = 0;

        try {
            this.bot?.stop();
        } catch (e) {
            Logger.error(
                `[channels:wechat:${this.type}] stop() 出错：`,
                e,
            );
        } finally {
            this.bot = null;
            this.authenticated = false;
            this.accountId = undefined;
            this.emitStatus();
        }
    }

    // ── 登录 ────────────────────────────────────────────────

    async getLoginQr(): Promise<string> {
        if (this.authenticated) {
            throw new Error('已登录，无需再次获取二维码');
        }
        if (!this.bot) {
            throw new Error('通道未启动');
        }
        if (this.lastQrUrl) return this.lastQrUrl;

        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.qrWaiters = this.qrWaiters.filter((w) => w.timer !== timer);
                reject(new Error(`等待二维码超时 (${QR_WAIT_TIMEOUT_MS}ms)`));
            }, QR_WAIT_TIMEOUT_MS);
            this.qrWaiters.push({ resolve, reject, timer });
        });
    }

    private buildLoginCallbacks() {
        return {
            onQrUrl: (url: string) => {
                this.lastQrUrl = url;
                const waiters = this.qrWaiters;
                this.qrWaiters = [];
                for (const w of waiters) {
                    clearTimeout(w.timer);
                    w.resolve(url);
                }
                this.sink.emit({ kind: 'qr', url });
            },
            onScanned: () => {
                this.sink.emit({ kind: 'login', state: 'scanned' });
            },
            onExpired: () => {
                this.lastQrUrl = undefined;
                this.sink.emit({ kind: 'login', state: 'expired' });
            },
            onVerifyCode: async (isRetry: boolean) => {
                this.sink.emit({
                    kind: 'login',
                    state: 'need-code',
                    retry: isRetry,
                });
                return this.waitForInput('verify-code');
            },
        };
    }

    // ── 输入挂起 ────────────────────────────────────────────

    private waitForInput(kind: string): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingInputs.delete(kind);
                reject(
                    new Error(
                        `[channels:wechat:${this.type}] 等待 ${kind} 超时`,
                    ),
                );
            }, VERIFY_CODE_TIMEOUT_MS);
            this.pendingInputs.set(kind, { resolve, reject, timer });
        });
    }

    private submitInput(kind: string, value: string): void {
        const pending = this.pendingInputs.get(kind);
        if (!pending) return;
        this.pendingInputs.delete(kind);
        clearTimeout(pending.timer);
        pending.resolve(value);
    }

    private clearQrWaiters(err: Error): void {
        const waiters = this.qrWaiters;
        this.qrWaiters = [];
        for (const w of waiters) {
            clearTimeout(w.timer);
            w.reject(err);
        }
    }

    // ── Bot 事件 ────────────────────────────────────────────

    private attachBotListeners(bot: WeChatBot): void {
        // SDK 事件：入站消息（push），直接翻译为 ChannelEvent。
        bot.onMessage((msg) => this.handleIncoming(msg));

        bot.on('login', (creds) => {
            this.authenticated = true;
            this.accountId = creds?.accountId;
            this.emitStatus();
            this.sink.emit({ kind: 'login', state: 'authenticated' });
        });

        bot.on('session:restored', (creds) => {
            this.authenticated = true;
            this.accountId = creds?.accountId;
            this.emitStatus();
            this.sink.emit({ kind: 'login', state: 'authenticated' });
        });

        bot.on('session:expired', () => {
            this.authenticated = false;
            this.accountId = undefined;
            this.emitStatus();
            this.sink.emit({ kind: 'login', state: 'expired' });
        });

        bot.on('error', (err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.error = message;
            this.emitStatus();
            Logger.error(
                `[channels:wechat:${this.type}] bot error：${message}`,
            );
            this.sink.emit({ kind: 'error', error: message });
        });
    }

    // ── 入站 ────────────────────────────────────────────────

    private handleIncoming(msg: IncomingMessage): void {
        this.lastMessageAt = Date.now();

        const envelope: ChannelIncomingEnvelope = {
            id: msg.messageId ?? randomUUID(),
            channelType: this.type,
            userId: msg.userId,
            text: msg.text,
            type: msg.type,
            timestamp:
                msg.timestamp instanceof Date
                    ? msg.timestamp.getTime()
                    : Date.now(),
            replyToMessageId: msg.quotedMessage?.messageId,
        };

        if (msg.messageId) {
            this.messageCache.set(msg.messageId, msg);
            this.messageOrder.push(msg.messageId);
            while (this.messageOrder.length > DEFAULT_MESSAGE_CACHE_SIZE) {
                const oldest = this.messageOrder.shift();
                if (oldest) this.messageCache.delete(oldest);
            }
        }

        // 落盘 inbox：这是协议层持久化保证；上层 agent 从该目录读。
        const inboxPath = join(this.agentDir, 'inbox', `${envelope.id}.json`);
        void writeFile(inboxPath, JSON.stringify(envelope, null, 2), 'utf8')
            .then(() => {
                // 落盘成功后，通过 sink 上报事件（manager 会转到 messages）。
                this.sink.emit({ kind: 'message', envelope });
            })
            .catch((e: unknown) => {
                const message = e instanceof Error ? e.message : String(e);
                Logger.error(
                    `[channels:wechat:${this.type}] 写 inbox 失败：${message}`,
                );
                this.sink.emit({ kind: 'error', error: message });
            });
    }

    /**
     * 最近缓存消息（旧→新）。用于 `getRecentMessages`。
     */
    getRecentMessages(): ChannelIncomingEnvelope[] {
        const out: ChannelIncomingEnvelope[] = [];
        for (const id of this.messageOrder) {
            const m = this.messageCache.get(id);
            if (!m) continue;
            out.push({
                id: m.messageId ?? id,
                channelType: this.type,
                userId: m.userId,
                text: m.text,
                type: m.type,
                timestamp:
                    m.timestamp instanceof Date
                        ? m.timestamp.getTime()
                        : Date.now(),
                replyToMessageId: m.quotedMessage?.messageId,
            });
        }
        return out;
    }

    // ── 出站 ────────────────────────────────────────────────

    async send(envelope: ChannelOutgoingEnvelope): Promise<void> {
        const bot = this.bot;
        if (!bot) throw new Error('通道未运行');

        const cached = envelope.replyToMessageId
            ? this.messageCache.get(envelope.replyToMessageId)
            : undefined;

        const send = (content: unknown) =>
            cached
                ? bot.reply(cached, content as never)
                : bot.send(envelope.userId, content as never);

        try {
            await bot.sendTyping(envelope.userId);
        } catch {
            // typing 失败不应阻塞投递。
        }

        if (
            typeof envelope.text === 'string' &&
            envelope.text.length > 0
        ) {
            await send({ text: envelope.text });
        }

        const media = envelope.media;
        if (!media) return;

        const content: Record<string, unknown> = {};
        if (media.caption) content.caption = media.caption;

        if (media.url) {
            content.url = media.url;
        } else if (media.data !== undefined) {
            const buf =
                typeof media.data === 'string'
                    ? Buffer.from(media.data, 'base64')
                    : media.data;
            if (media.kind === 'image') content.image = buf;
            else if (media.kind === 'video') content.video = buf;
            else content.file = buf;
        } else {
            return;
        }
        if (media.fileName) content.fileName = media.fileName;
        await send(content);
    }

    // ── outbox 轮询（协议层事件源） ─────────────────────────

    private startOutboxPolling(): void {
        if (this.outboxTimer) return;
        this.outboxTimer = setInterval(() => {
            void this.processOutbox();
        }, OUTBOX_POLL_INTERVAL_MS);
        void this.processOutbox();
    }

    private async processOutbox(): Promise<void> {
        if (this.outboxProcessing) return;
        this.outboxProcessing = true;

        try {
            const outboxDir = join(this.agentDir, 'outbox');
            let names: string[];
            try {
                names = await readdir(outboxDir);
            } catch {
                return;
            }

            for (const name of names) {
                if (!name.endsWith('.json')) continue;
                const filePath = join(outboxDir, name);
                try {
                    const raw = await readFile(filePath, 'utf8');
                    const envelope = JSON.parse(raw) as ChannelOutgoingEnvelope;
                    await this.send(envelope);
                    await remove(filePath);
                } catch (e) {
                    const message =
                        e instanceof Error ? e.message : String(e);
                    Logger.error(
                        `[channels:wechat:${this.type}] 处理 outbox/${name} 失败：${message}`,
                    );
                    const deadDir = join(outboxDir, 'dead');
                    await mkdir(deadDir, { recursive: true }).catch(
                        () => undefined,
                    );
                    await rename(filePath, join(deadDir, name)).catch(
                        () => undefined,
                    );
                }
            }
        } finally {
            this.outboxProcessing = false;
        }
    }

    // ── 命令 ────────────────────────────────────────────────

    async handleCommand(
        command: string,
        payload?: unknown,
    ): Promise<unknown> {
        switch (command) {
            case 'status':
                return this.getRuntimeInfo();
            case 'submit-verify-code': {
                const p = (payload ?? {}) as { code?: string };
                if (typeof p.code !== 'string' || p.code.length === 0) {
                    throw new Error('submit-verify-code 需要非空字符串 code');
                }
                this.submitInput('verify-code', p.code);
                return { ok: true };
            }
            case 'send':
                return this.send(payload as ChannelOutgoingEnvelope);
            default:
                throw new Error(
                    `[channels:wechat:${this.type}] 未知命令：${command}`,
                );
        }
    }

    // ── 状态广播 ────────────────────────────────────────────

    private emitStatus(): void {
        const runtime = this.getRuntimeInfo();
        const event: ChannelEvent = { kind: 'status', runtime };
        this.sink.emit(event);
    }
}
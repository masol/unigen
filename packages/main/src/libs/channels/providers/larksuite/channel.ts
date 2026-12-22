// packages/main/src/libs/channels/providers/larksuite/channel.ts
/**
 * 飞书通道实现（基于 `@larksuiteoapi/node-sdk`）。
 *
 * ── 生命周期语义（与微信完全对齐）─────────────────────────────────────
 *
 * 二维码 / 关联（v1）：
 *   - 通过 `lark.registerApp({ addons })` 走 OAuth 2.0 Device Flow，
 *     用户扫码后 SDK 返回 `client_id` / `client_secret`；
 *   - 若 storageDir 中已有凭据（`linked=true` 历史），走「增量更新」：
 *     传 `appId` 让用户重扫补权限/事件订阅，凭据不变；
 *   - 若无凭据，则创建新应用，credentials 落盘。
 *
 * 会话存活（loggedIn）：
 *   - 使用 `WSClient` 建立长连接；`wsClient.start({ eventDispatcher })`
 *     成功后置 `status=running, loggedIn=true`。
 *   - 与微信的 `bot.run()` 一致的 fire-and-forget 语义：不阻塞 start()。
 *
 * 入站消息：
 *   - `im.message.receive_v1` 事件 → 解析 content（JSON）→ 下载二进制
 *     附件到 `<agentDir>/inbox/files/` → 写 inbox JSON → `dispatchMessage`。
 *   - 忽略 `sender_type === 'app'`（防止机器人自己发出的消息回环）；
 *   - 通过 `inFlight` + `messageCache` 双保险避免飞书事件重推导致重复处理。
 *
 * 出站消息：
 *   - 优先走 `im.message.reply`（挂到原消息下），无 replyToMessageId 时
 *     退化为 `im.message.create`（chat_id / open_id）。
 *   - 图片 / 文件需先 `im.image.create` / `im.file.create` 上传换 key。
 *   - 一个飞书消息不能同时携带 text + media，故拆为多条发送。
 *
 * ⚠ 首次使用前置条件（**非代码可自动解决**）：
 *   飞书应用的事件订阅方式（长连接 / Webhook）**不能**通过 registerApp
 *   addons 配置（属于敏感配置）。若用户首次关联后收不到消息，需要在
 *   飞书开发者后台「事件订阅」页面，确认：
 *     1) 订阅方式 = 使用长连接接收事件
 *     2) 已订阅事件 = im.message.receive_v1
 *   本类不主动调用 update config API（避免依赖未稳定 API 路径）。
 */

import { channelAgentDir } from '$libs/utils/sys/dir.js';
import type {
    ChannelIncomingEnvelope,
    ChannelMessageKind,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelStatusKind,
} from '$types/shared/channels.js';
import * as lark from '@larksuiteoapi/node-sdk';
import Logger from 'electron-log/main.js';
import { ensureDir } from 'fs-extra';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BootstrapConfig, IChannel } from '../../api.js';
import { dispatchEvent } from '../../event/index.js';
import { dispatchMessage } from '../../messages/index.js';

const DEFAULT_MESSAGE_CACHE_SIZE = 1000;
const CREDENTIALS_FILE = 'credentials.json';

interface FeishuCredentials {
    clientId: string;
    clientSecret: string;
}

interface CachedMessage {
    messageId: string;
    chatId: string;
    userId: string;
    messageType: string;
    timestamp: number;
    text: string;
    type: ChannelMessageKind;
}

interface FeishuIncomingEvent {
    sender: {
        sender_id: {
            open_id?: string;
            user_id?: string;
            union_id?: string;
        };
        sender_type: string;
        tenant_key?: string;
    };
    message: {
        message_id: string;
        chat_id: string;
        chat_type: 'p2p' | 'group' | 'topic';
        message_type: string;
        content: string;
        create_time: string;
        root_id?: string;
        parent_id?: string;
        mentions?: Array<{
            key: string;
            id: { open_id?: string; user_id?: string };
            name: string;
            tenant_key?: string;
        }>;
    };
}

export class LarkSuiteChannel implements IChannel {
    readonly type = 'larksuite' as const;

    private readonly storageDir: string;
    private status: ChannelStatusKind = 'stopped';
    /** 易失：WSClient 长连接是否存活。与持久化 linked 无关。 */
    private loggedIn = false;
    private accountId?: string;
    private error?: string;
    private startedAt?: number;
    private lastMessageAt?: number;

    private client: lark.Client | null = null;
    private wsClient: lark.WSClient | null = null;

    private credentials?: FeishuCredentials;

    private readonly messageCache = new Map<string, CachedMessage>();
    private readonly messageOrder: string[] = [];
    /** 正在处理的 messageId，防飞书事件重推导致的重复处理。 */
    private readonly inFlight = new Set<string>();

    // ── registerApp 相关 ────────────────────────────────
    private loginAbort?: AbortController;
    private pendingQrLogin?: Promise<string>;
    private registerRunning = false;

    constructor(bootstrap: BootstrapConfig) {
        this.storageDir = bootstrap.storageDir;
    }

    // ── 状态 ────────────────────────────────────────────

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

    // ── 生命周期 ────────────────────────────────────────

    async start(): Promise<void> {
        if (this.status === 'running' || this.status === 'starting') return;

        this.status = 'starting';
        this.loggedIn = false;
        this.error = undefined;
        this.emitStatus();

        try {
            const creds = this.credentials ?? (await this.loadCredentials());
            if (!creds) {
                throw new Error(
                    '尚未关联飞书应用凭据，请先完成扫码关联。',
                );
            }
            this.credentials = creds;

            // 保证 inbox/outbox 目录存在
            await ensureDir(channelAgentDir(this.type, 'inbox'));
            await ensureDir(channelAgentDir(this.type, 'outbox'));

            const client = new lark.Client({
                appId: creds.clientId,
                appSecret: creds.clientSecret,
                appType: lark.AppType.SelfBuild,
                domain: lark.Domain.Feishu,
            });
            this.client = client;

            const wsClient = new lark.WSClient({
                appId: creds.clientId,
                appSecret: creds.clientSecret,
                domain: lark.Domain.Feishu,
                loggerLevel: lark.LoggerLevel.info,
            });
            this.wsClient = wsClient;

            const eventDispatcher = new lark.EventDispatcher({}).register({
                'im.message.receive_v1': async (data) => {
                    try {
                        await this.handleIncomingEvent(
                            data as unknown as FeishuIncomingEvent,
                        );
                    } catch (e) {
                        const message =
                            e instanceof Error ? e.message : String(e);
                        Logger.error(
                            `[channels:larksuite] 处理入站事件异常：${message}`,
                        );
                    }
                },
            });

            this.startWsClient(wsClient, eventDispatcher);

            // WSClient 是长连接 + 自动重试模式；start 后即视为 running，
            // 后续异步失败会通过 startWsClient 内的 catch 回写到 error。
            this.status = 'running';
            this.loggedIn = true;
            this.startedAt = Date.now();
            this.accountId = creds.clientId;
            this.emitStatus();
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
        this.loggedIn = false;
        this.emitStatus();

        // 中断进行中的 registerApp（用户取消 / 应用退出）
        if (this.loginAbort) {
            try {
                this.loginAbort.abort();
            } catch {
                /* ignore */
            }
            this.loginAbort = undefined;
        }
        this.registerRunning = false;
        this.pendingQrLogin = undefined;

        // 关闭长连接
        const ws = this.wsClient as unknown as {
            close?: () => void;
            stop?: () => void;
        } | null;
        if (ws) {
            try {
                if (typeof ws.close === 'function') ws.close();
                else if (typeof ws.stop === 'function') ws.stop();
            } catch (e) {
                Logger.error(`[channels:larksuite] 关闭 WSClient 出错：`, e);
            }
        }
        this.wsClient = null;
        this.client = null;

        this.messageCache.clear();
        this.messageOrder.length = 0;
        this.inFlight.clear();

        this.accountId = undefined;
        this.emitStatus();
    }

    /**
     * 启动 WSClient（fire-and-forget）。兼容 SDK 可能返回 Promise 的版本：
     * 若返回 rejected promise，则回写 status=error。
     */
    private startWsClient(
        wsClient: lark.WSClient,
        eventDispatcher: lark.EventDispatcher,
    ): void {
        try {
            const result = wsClient.start({ eventDispatcher }) as unknown;
            if (
                result &&
                typeof (result as { then?: unknown }).then === 'function'
            ) {
                void Promise.resolve(result).catch((err) => {
                    const message =
                        err instanceof Error ? err.message : String(err);
                    Logger.error(
                        `[channels:larksuite] WSClient 连接异常：${message}`,
                    );
                    // 仅当仍是当前实例时回写，避免与新一次 start 冲突
                    if (this.wsClient === wsClient) {
                        this.error = message;
                        this.status = 'error';
                        this.loggedIn = false;
                        this.emitStatus();
                    }
                });
            }
        } catch (e) {
            Logger.error(`[channels:larksuite] WSClient.start 抛出：`, e);
            throw e;
        }
    }

    // ── 登录（扫码创建 / 增量更新应用） ────────────────

    async getLoginQr(): Promise<string> {
        if (this.status === 'running' || this.status === 'starting') {
            throw new Error('当前会话运行中，请先停止通道再重新关联');
        }

        if (this.pendingQrLogin) return this.pendingQrLogin;

        const abort = new AbortController();
        this.loginAbort = abort;

        let qrResolve!: (url: string) => void;
        let qrReject!: (err: Error) => void;
        const qrPromise = new Promise<string>((resolve, reject) => {
            qrResolve = resolve;
            qrReject = reject;
        });
        this.pendingQrLogin = qrPromise;

        void this.runRegisterApp(abort, qrResolve, qrReject);

        return qrPromise;
    }

    /**
     * 后台 registerApp 流程。
     *
     * ⚠ 语义时序：
     *   1. `onQRCodeReady` 触发 → `qrResolve(url)`（getLoginQr 立刻返回给 UI）；
     *   2. 用户扫码确认 → `registerApp` promise resolve → 保存凭据 →
     *      触发 `login.authenticated`（让上层写 linked=true + reconcile）。
     *   3. 用户取消 → abort 或 `access_denied` → `qrReject`。
     */
    private async runRegisterApp(
        abort: AbortController,
        qrResolve: (url: string) => void,
        qrReject: (err: Error) => void,
    ): Promise<void> {
        if (this.registerRunning) return;
        this.registerRunning = true;

        try {
            const prevCreds =
                this.credentials ?? (await this.loadCredentials());
            const appId = prevCreds?.clientId;

            const result = await lark.registerApp({
                ...(appId ? { appId } : {}),
                signal: abort.signal,
                onQRCodeReady: (info) => {
                    qrResolve(info.url);
                    this.notifyQr(info.url);
                    Logger.info(
                        `[channels:larksuite] 二维码就绪（${info.expireIn}s 有效）；` +
                        `mode=${appId ? 'update' : 'create'}`,
                    );
                },
                onStatusChange: (info) => {
                    Logger.debug(
                        `[channels:larksuite] registerApp status=${info.status}` +
                        (info.interval
                            ? ` interval=${info.interval}ms`
                            : ''),
                    );
                },
                addons: {
                    scopes: {
                        tenant: ['im:message:send_as_bot'],
                    },
                    events: {
                        items: {
                            tenant: ['im.message.receive_v1'],
                        },
                    },
                },
            });

            // 若在 registerApp resolve 之前之后 chunk 已经 abort（用户点了取消）
            // abort.signal.aborted 为 true，说明上层已放弃本次注册。
            if (abort.signal.aborted || this.loginAbort !== abort) {
                Logger.info(
                    '[channels:larksuite] registerApp 完成时已被取消，丢弃凭据',
                );
                return;
            }

            const next: FeishuCredentials = {
                clientId: result.client_id,
                clientSecret: result.client_secret,
            };
            await this.saveCredentials(next);
            this.credentials = next;
            this.accountId = next.clientId;

            Logger.info(
                `[channels:larksuite] 应用已授权：client_id=${next.clientId.slice(0, 12)}...`,
            );

            this.pendingQrLogin = undefined;
            this.loginAbort = undefined;
            this.registerRunning = false;

            // 触发上层：写 linked=true + reconcile（已绑定 agentDir → 起通道）
            this.notifyLogin('authenticated');
        } catch (e) {
            this.pendingQrLogin = undefined;
            this.loginAbort = undefined;
            this.registerRunning = false;

            const err = e as {
                code?: string;
                description?: string;
                message?: string;
            };
            const code = err.code ?? 'unknown';
            const desc = err.description ?? err.message ?? String(e);

            if (code === 'abort') {
                // 用户主动取消 → 静默处理，不视为错误
                Logger.info('[channels:larksuite] 用户取消扫码关联');
                qrReject(new Error('用户取消'));
                return;
            }

            if (code === 'expired_token') {
                this.notifyLogin('expired');
                qrReject(new Error('二维码已过期，请重新发起关联'));
                return;
            }

            if (code === 'access_denied') {
                this.notifyLogin('expired');
                qrReject(new Error('用户拒绝了授权'));
                return;
            }

            Logger.error(
                `[channels:larksuite] registerApp 失败 code=${code}：${desc}`,
            );
            this.notifyError(desc);
            qrReject(new Error(desc));
        }
    }

    // ── 凭据持久化 ──────────────────────────────────────

    private async loadCredentials(): Promise<FeishuCredentials | null> {
        const path = join(this.storageDir, CREDENTIALS_FILE);
        try {
            const raw = await readFile(path, 'utf8');
            const parsed = JSON.parse(raw) as Partial<FeishuCredentials>;
            if (
                typeof parsed.clientId === 'string' &&
                parsed.clientId.length > 0 &&
                typeof parsed.clientSecret === 'string' &&
                parsed.clientSecret.length > 0
            ) {
                return {
                    clientId: parsed.clientId,
                    clientSecret: parsed.clientSecret,
                };
            }
            return null;
        } catch {
            return null;
        }
    }

    private async saveCredentials(creds: FeishuCredentials): Promise<void> {
        await ensureDir(this.storageDir);
        const path = join(this.storageDir, CREDENTIALS_FILE);
        await writeFile(path, JSON.stringify(creds, null, 2), 'utf8');
    }

    // ── 入站 ────────────────────────────────────────────

    private async handleIncomingEvent(
        event: FeishuIncomingEvent,
    ): Promise<void> {
        const { sender, message } = event;
        const messageId = message.message_id;

        // 忽略机器人自己发出的消息（防回环）
        if (sender.sender_type === 'app') return;

        // 防事件重推 / 并发处理
        if (this.inFlight.has(messageId) || this.messageCache.has(messageId)) {
            Logger.debug(
                `[channels:larksuite] 重复消息 messageId=${messageId}，忽略`,
            );
            return;
        }

        const userId =
            sender.sender_id.open_id ??
            sender.sender_id.user_id ??
            sender.sender_id.union_id;
        if (!userId) {
            Logger.warn('[channels:larksuite] 事件缺少 sender_id，忽略');
            return;
        }

        this.inFlight.add(messageId);
        try {
            this.lastMessageAt = Date.now();

            const chatId = message.chat_id;

            let content: Record<string, unknown> = {};
            try {
                content = JSON.parse(message.content || '{}');
            } catch (e) {
                Logger.warn(
                    `[channels:larksuite] 解析内容失败 (msg=${messageId})：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
            }

            let text = '';
            let kind: ChannelMessageKind = 'text';
            const files: string[] = [];

            switch (message.message_type) {
                case 'text': {
                    let t = String(content.text ?? '');
                    if (
                        Array.isArray(message.mentions) &&
                        message.mentions.length > 0
                    ) {
                        for (const m of message.mentions) {
                            if (
                                typeof m?.key === 'string' &&
                                typeof m?.name === 'string'
                            ) {
                                t = t.split(m.key).join(`@${m.name}`);
                            }
                        }
                    }
                    text = t;
                    kind = 'text';
                    break;
                }
                case 'post': {
                    text = extractPostText(content);
                    kind = 'text';
                    break;
                }
                case 'image': {
                    const imageKey = String(content.image_key ?? '');
                    if (imageKey) {
                        const path = await this.downloadMedia(
                            messageId,
                            imageKey,
                            'image',
                        );
                        if (path) files.push(path);
                    }
                    kind = 'image';
                    break;
                }
                case 'file': {
                    const fileKey = String(content.file_key ?? '');
                    const fileName =
                        typeof content.file_name === 'string'
                            ? content.file_name
                            : undefined;
                    if (fileKey) {
                        const path = await this.downloadMedia(
                            messageId,
                            fileKey,
                            'file',
                            fileName,
                        );
                        if (path) files.push(path);
                    }
                    kind = 'file';
                    break;
                }
                case 'audio': {
                    const fileKey = String(content.file_key ?? '');
                    if (fileKey) {
                        const path = await this.downloadMedia(
                            messageId,
                            fileKey,
                            'file',
                            undefined,
                            '.opus',
                        );
                        if (path) files.push(path);
                    }
                    kind = 'voice';
                    break;
                }
                case 'media': {
                    const fileKey = String(content.file_key ?? '');
                    const fileName =
                        typeof content.file_name === 'string'
                            ? content.file_name
                            : undefined;
                    if (fileKey) {
                        const path = await this.downloadMedia(
                            messageId,
                            fileKey,
                            'file',
                            fileName,
                        );
                        if (path) files.push(path);
                    }
                    kind = 'video';
                    break;
                }
                case 'sticker': {
                    kind = 'image';
                    break;
                }
                case 'interactive': {
                    text = '[卡片消息]';
                    kind = 'text';
                    break;
                }
                default: {
                    text = `[${message.message_type}]`;
                    kind = 'text';
                }
            }

            const rawTime = Number(message.create_time);
            const timestamp =
                Number.isFinite(rawTime) && rawTime > 0
                    ? rawTime < 1e12
                        ? rawTime * 1000
                        : rawTime
                    : Date.now();

            const envelope: ChannelIncomingEnvelope = {
                id: messageId,
                channelType: this.type,
                userId,
                text,
                type: kind,
                timestamp,
                replyToMessageId: message.parent_id ?? message.root_id,
                ...(files.length > 0 ? { files } : {}),
            };

            // 缓存：供 send() 与 getRecentMessages() 使用
            this.messageCache.set(messageId, {
                messageId,
                chatId,
                userId,
                messageType: message.message_type,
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

            // 写 inbox JSON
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
                    `[channels:larksuite] 写 inbox JSON 失败 (msg=${messageId})：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
            }

            this.notifyMessage(envelope);
        } catch (e) {
            const message2 =
                e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:larksuite] 处理入站消息失败 (msg=${messageId})：${message2}`,
            );
            this.notifyError(message2);
        } finally {
            this.inFlight.delete(messageId);
        }
    }

    /**
     * 下载消息附件到本地。失败返回 null（不丢文本摘要）。
     */
    private async downloadMedia(
        messageId: string,
        fileKey: string,
        type: 'image' | 'file',
        fileNameHint?: string,
        fallbackExt?: string,
    ): Promise<string | null> {
        const client = this.client;
        if (!client) return null;

        try {
            const dir = channelAgentDir(this.type, 'inbox', 'files');
            await ensureDir(dir);

            const ext = pickExtension(fileNameHint, type, fallbackExt);
            const safeKey = fileKey.replace(/[^A-Za-z0-9._-]/g, '_');
            const targetPath = join(dir, `${messageId}-${safeKey}${ext}`);

            const resp = await client.im.messageResource.get({
                path: {
                    message_id: messageId,
                    file_key: fileKey,
                },
                params: { type },
            });

            await resp.writeFile(targetPath);
            return targetPath;
        } catch (e) {
            Logger.warn(
                `[channels:larksuite] 下载附件失败 (msg=${messageId}, key=${fileKey})：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            return null;
        }
    }

    // ── 消息缓存查询 ────────────────────────────────────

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

    // ── 出站 ────────────────────────────────────────────

    async send(envelope: ChannelOutgoingEnvelope): Promise<void> {
        const client = this.client;
        if (!client) throw new Error('通道未运行');

        const target = this.resolveSendTarget(envelope);
        if (!target) {
            throw new Error(
                `找不到回复目标会话（userId=${envelope.userId}）`,
            );
        }

        if (typeof envelope.text === 'string' && envelope.text.length > 0) {
            await this.sendText(client, target, envelope.text);
        }

        if (envelope.media) {
            await this.sendMedia(client, target, envelope.media);
        }
    }

    private resolveSendTarget(envelope: ChannelOutgoingEnvelope): {
        messageId?: string;
        chatId?: string;
        userId?: string;
    } | null {
        if (envelope.replyToMessageId) {
            const m = this.messageCache.get(envelope.replyToMessageId);
            if (m) {
                return {
                    messageId: m.messageId,
                    chatId: m.chatId,
                    userId: m.userId,
                };
            }
            // 缓存 miss 但仍可用 message_id 走 reply（飞书 reply 只需要 message_id）
            return { messageId: envelope.replyToMessageId };
        }

        // 无 replyToMessageId：按 userId 找最近一条入站消息
        for (let i = this.messageOrder.length - 1; i >= 0; i--) {
            const m = this.messageCache.get(this.messageOrder[i]);
            if (m && m.userId === envelope.userId) {
                return {
                    messageId: m.messageId,
                    chatId: m.chatId,
                    userId: m.userId,
                };
            }
        }
        return null;
    }

    private async sendText(
        client: lark.Client,
        target: { messageId?: string; chatId?: string; userId?: string },
        text: string,
    ): Promise<void> {
        const content = JSON.stringify({ text });
        await this.deliverContent(client, target, {
            content,
            msg_type: 'text',
        });
    }

    private async sendMedia(
        client: lark.Client,
        target: { messageId?: string; chatId?: string; userId?: string },
        media: NonNullable<ChannelOutgoingEnvelope['media']>,
    ): Promise<void> {
        const buffer = await this.loadMediaBuffer(media);
        if (!buffer || buffer.length === 0) {
            Logger.warn('[channels:larksuite] 无有效 media 数据，跳过');
            return;
        }

        if (media.kind === 'image') {
            const res = await client.im.image.create({
                data: {
                    image_type: 'message',
                    image: buffer,
                },
            });
            const imageKey = (res as { image_key?: string }).image_key;
            if (!imageKey) {
                Logger.warn('[channels:larksuite] 上传图片未返回 image_key');
                return;
            }
            await this.deliverContent(client, target, {
                content: JSON.stringify({ image_key: imageKey }),
                msg_type: 'image',
            });
            return;
        }

        // file / video → 上传为文件消息（video 目前也做文件发送）
        const fileType = media.kind === 'video' ? 'mp4' : 'stream';
        const fileName =
            media.fileName ??
            (media.kind === 'video' ? 'video.mp4' : 'file.bin');

        const res = await client.im.file.create({
            data: {
                file_type: fileType,
                file_name: fileName,
                file: buffer,
            },
        });
        const fileKey = (res as { file_key?: string }).file_key;
        if (!fileKey) {
            Logger.warn('[channels:larksuite] 上传文件未返回 file_key');
            return;
        }
        await this.deliverContent(client, target, {
            content: JSON.stringify({ file_key: fileKey }),
            msg_type: 'file',
        });
    }

    private async loadMediaBuffer(
        media: NonNullable<ChannelOutgoingEnvelope['media']>,
    ): Promise<Buffer | null> {
        if (media.data !== undefined) {
            if (typeof media.data === 'string') {
                return Buffer.from(media.data, 'base64');
            }
            return media.data;
        }
        if (media.url) {
            try {
                const resp = await fetch(media.url);
                if (!resp.ok) {
                    Logger.warn(
                        `[channels:larksuite] 拉取 media.url 失败 status=${resp.status}`,
                    );
                    return null;
                }
                const arr = await resp.arrayBuffer();
                return Buffer.from(arr);
            } catch (e) {
                Logger.warn(
                    `[channels:larksuite] 拉取 media.url 出错：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
                return null;
            }
        }
        return null;
    }

    private async deliverContent(
        client: lark.Client,
        target: { messageId?: string; chatId?: string; userId?: string },
        payload: { content: string; msg_type: string },
    ): Promise<void> {
        if (target.messageId) {
            await client.im.message.reply({
                path: { message_id: target.messageId },
                data: payload,
            });
            return;
        }
        if (target.chatId) {
            await client.im.message.create({
                params: { receive_id_type: 'chat_id' },
                data: {
                    receive_id: target.chatId,
                    content: payload.content,
                    msg_type: payload.msg_type,
                },
            });
            return;
        }
        if (target.userId) {
            await client.im.message.create({
                params: { receive_id_type: 'open_id' },
                data: {
                    receive_id: target.userId,
                    content: payload.content,
                    msg_type: payload.msg_type,
                },
            });
            return;
        }
        throw new Error('缺少接收目标（messageId / chatId / userId 均为空）');
    }

    // ── 命令 ────────────────────────────────────────────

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
                throw new Error(
                    `[channels:larksuite] 未知命令：${command}`,
                );
        }
    }

    // ── 事件上报 ────────────────────────────────────────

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
        state: 'qr' | 'scanned' | 'expired' | 'need-code' | 'authenticated',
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

/** 从富文本 post 内容中提取纯文本。 */
function extractPostText(content: Record<string, unknown>): string {
    const parts: string[] = [];
    if (typeof content.title === 'string' && content.title.trim()) {
        parts.push(content.title);
    }
    const rows = content.content;
    if (Array.isArray(rows)) {
        for (const row of rows) {
            if (!Array.isArray(row)) continue;
            for (const el of row) {
                if (!el || typeof el !== 'object') continue;
                const e = el as { tag?: string; text?: string };
                if (typeof e.text === 'string' && e.text.length > 0) {
                    parts.push(e.text);
                }
            }
        }
    }
    return parts.join('\n').trim();
}

function pickExtension(
    fileNameHint: string | undefined,
    type: 'image' | 'file',
    fallbackExt?: string,
): string {
    if (fileNameHint) {
        const dot = fileNameHint.lastIndexOf('.');
        if (dot >= 0 && dot < fileNameHint.length - 1) {
            const ext = fileNameHint.slice(dot);
            if (/^\.[A-Za-z0-9]{1,8}$/.test(ext)) return ext;
        }
    }
    if (type === 'image') return '.jpg';
    return fallbackExt ?? '.bin';
}
// packages/main/src/libs/channels/providers/wechat/channel.ts
/**
 * 微信通道实现（基于 `@wechatbot/wechatbot`）—— v2。
 *
 * 核心变化（v6）：
 *   - 通道**不再**持有外部 `onMessage` 回调集合，也不再持有 `agentDir`；
 *   - 所有事件（状态、登录、消息、错误）都通过 `dispatchEvent` /
 *     `dispatchMessage` 直接上报到业务层（不再经过 Manager 的 notifyXxx）；
 *   - 所有目录（inbox/outbox）都通过 `channelAgentDir(this.type, ...)` 派生，
 *     不再假设 `agentDir` 结构 —— channel 只操作 `<userData>/channels/<type>/`
 *     下的目录。
 *
 *   「消息事件」的『事件 vs 轮询』：
 *     - 入站（receive）：SDK 自身提供 push 事件（`onMessage`），
 *       通道将其翻译为 `ChannelIncomingEnvelope` 并 `dispatchMessage`。**无需轮询**。
 *     - 出站（send 的 outbox 部分）：`outbox` 是通过轮询感知的。
 *       本类保留 outbox 轮询（1s），因为这是协议约定而非事件源。
 *
 * 凭据与存储：
 *   - SDK 的 `storage: 'file'` 写入 `storageDir`（Manager 注入）。
 *   - 通道自身只使用 `channelAgentDir(this.type, 'inbox'/'outbox')` 与
 *     `storageDir`；与业务侧 `ChannelConfig.agentDir` 完全无关。
 *
 *   「重新关联」的凭据处理：
 *     - 用户主动重启「关联」时，需要强制走**扫码**而非会话恢复
 *       （否则 SDK 读到 storageDir 里的旧凭据会立即 `session:restored` →
 *       广播 authenticated → 弹窗「成功」并关闭，从来没让用户看到二维码）。
 *     - 因此在 `getLoginQr()` 中，若 storageDir 已有旧凭据，先备份 + 清空，
 *       再交给 SDK 走扫码。
 *     - 备份的生命周期：
 *         · 扫码成功（`login` 事件）→ 删除备份（新凭据已在 storageDir 中）；
 *         · `stop()`（用户取消 / 退出 / 失败回滚）→ 恢复备份，
 *           让 `orpc.cancelLogin` 能依 `authenticated=true` 重新 `start()` 并
 *           从 `storageDir` 恢复旧会话。
 *     - 首次关联（storageDir 空）时，本机制自动 no-op。
 *
 * ── 状态机 ──────────────────────────────────────────────────────────
 *   stopped ──start()──▶ starting ──(bot.run)──▶ running ──(stop)──▶ stopped
 *                        │
 *                        └─(bot.run 失败)─▶ error
 */

import { channelAgentDir } from '$libs/utils/sys/dir.js';
import type {
    ChannelIncomingEnvelope,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelStatusKind,
} from '$types/shared/channels.js';
import { WeChatBot, type IncomingMessage } from '@wechatbot/wechatbot';
import Logger from 'electron-log/main.js';
import {
    copy,
    emptyDir,
    ensureDir,
    remove,
} from 'fs-extra';
import { randomUUID } from 'node:crypto';
import {
    mkdir,
    readdir,
    readFile,
    rename,
    writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { BootstrapConfig, IChannel } from '../../api.js';
import { dispatchEvent } from '../../event/index.js';
import { dispatchMessage } from '../../messages/index.js';
import { UnigenBotAgent } from '../utils.js';

const OUTBOX_POLL_INTERVAL_MS = 1000;
const VERIFY_CODE_TIMEOUT_MS = 120_000;
const QR_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_MESSAGE_CACHE_SIZE = 1000;
/** 「重新关联」期间旧凭据的备份目录后缀（与 storageDir 同级）。 */
const RELOGIN_BACKUP_SUFFIX = '.relogin-backup';

interface PendingInput {
    resolve: (value: string) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

export class WeChatChannel implements IChannel {
    readonly type = 'wechat' as const;

    private readonly storageDir: string;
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

    private pendingQrLogin?: Promise<string>;

    /**
     * 「重新关联」期间旧凭据的备份目录；`undefined` 表示当前未处于
     * 重新关联备份态。
     *
     * 见文件头「凭据与存储」一节：由 `getLoginQr` 创建，`stop()` 或
     * `login` 事件清理。
     */
    private loginBackupDir?: string;

    constructor(bootstrap: BootstrapConfig) {
        this.storageDir = bootstrap.storageDir;
    }

    // ── 状态 ────────────────────────────────────────────────

    getRuntimeInfo(): ChannelRuntimeInfo {
        return {
            type: this.type,
            status: this.status,
            accountId: this.accountId,
            error: this.error,
            startedAt: this.startedAt,
            lastMessageAt: this.lastMessageAt,
        };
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
            const inboxDir = channelAgentDir(this.type, 'inbox');
            const outboxDir = channelAgentDir(this.type, 'outbox');
            await ensureDir(inboxDir);
            await ensureDir(outboxDir);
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
                    // stop() 可能在 bot.run() 完成前发生；避免把已停止的实例
                    // 重新置为 running 并启动 outbox 定时器。
                    if (this.bot !== bot) return;
                    this.status = 'running';
                    this.startedAt = Date.now();
                    this.emitStatus();
                    this.startOutboxPolling();
                })
                .catch((e: unknown) => {
                    if (this.bot !== bot) return;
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

        this.lastQrUrl = undefined;
        this.clearQrWaiters(new Error('通道已停止'));
        this.resetPendingQrLogin(new Error('通道已停止'));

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

        // bot 已停止后再恢复凭据，避免 SDK 占用 storageDir。
        // 语义：
        //   - 用户取消「重新关联」→ stop 被调用 → 恢复旧凭据（保留会话）；
        //   - 应用退出 / 失败回滚→ 同上，让下次启动能看到旧会话；
        //   - 无备份 → no-op。
        await this.restoreBackupIfAny();
    }

    // ── 登录 ────────────────────────────────────────────────

    async getLoginQr(): Promise<string> {
        if (this.authenticated) {
            const err = new Error('已登录，无需再次获取二维码');
            throw err;
        }

        // 重新关联场景：若 storageDir 已有旧凭据，先备份 + 清空，
        // 强制 SDK 走「扫码」而非「会话恢复（session:restored）」。
        // 否则用户在弹窗里看不到二维码，SDK 一启动就广播 authenticated
        // 事件 → 弹窗「成功」并关闭（本文最顶端 docstring 的详细说明）。
        await this.backupStorageBeforeRelogin();

        if (!this.bot) {
            await this.start();
        }

        if (!this.bot) {
            throw new Error('通道启动失败，无法获取二维码');
        }

        const pending = this.pendingQrLogin;
        if (pending) return pending;

        const p = this.createQrWaiter();
        this.pendingQrLogin = p;

        p.then(
            () => this.resetPendingQrLogin(),
            () => this.resetPendingQrLogin(),
        );

        return p;
    }

    private resetPendingQrLogin(err?: Error): void {
        const pending = this.pendingQrLogin;
        if (!pending) return;
        this.pendingQrLogin = undefined;
        if (err) {
            void Promise.resolve().then(() => {
                void pending.catch(() => undefined);
            });
        }
    }

    private createQrWaiter(): Promise<string> {
        if (this.lastQrUrl) {
            return Promise.resolve(this.lastQrUrl);
        }
        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.qrWaiters = this.qrWaiters.filter(
                    (w) => w.timer !== timer,
                );
                reject(
                    new Error(`等待二维码超时 (${QR_WAIT_TIMEOUT_MS}ms)`),
                );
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
                this.notifyQr(url);
            },
            onScanned: () => {
                this.notifyLogin('scanned');
            },
            onExpired: () => {
                this.lastQrUrl = undefined;
                const err = new Error('二维码已过期');
                // 若仍有等待二维码的调用，应立即失败，而不是拖到 60s 超时。
                this.clearQrWaiters(err);
                this.resetPendingQrLogin(err);
                this.notifyLogin('expired');
            },
            onVerifyCode: async (isRetry: boolean) => {
                this.notifyLogin('need-code', isRetry);
                return this.waitForInput('verify-code');
            },
        };
    }

    // ── 重新关联时的凭据备份 / 恢复 / 清理 ──────────────────

    /**
     * 重新关联前：若 `storageDir` 里已有旧凭据，把它备份到旁路目录并清空
     * `storageDir`，迫使 SDK 走「扫码」（否则会在 `start()` 里直接
     * `session:restored`，跳过了整个扫码流程）。
     *
     * - 首次关联（storageDir 空或不存在）→ no-op。
     * - 幂等：若 `loginBackupDir` 已在备份态，直接返回。
     * - 即使 storageDir 空，也顺手清掉可能由上次异常退出遗留的旧 backup。
     */
    private async backupStorageBeforeRelogin(): Promise<void> {
        if (this.loginBackupDir) return;

        const backupDir = `${this.storageDir}${RELOGIN_BACKUP_SUFFIX}`;

        let hasEntries;
        try {
            const entries = await readdir(this.storageDir);
            hasEntries = entries.length > 0;
        } catch {
            // 目录不存在（首次关联场景）→ 无需备份。
            hasEntries = false;
        }

        if (!hasEntries) {
            // 清理上次异常退出可能遗留的 backup（无害兜底）。
            await remove(backupDir).catch(() => undefined);
            return;
        }

        try {
            await remove(backupDir);
            await ensureDir(backupDir);
            await copy(this.storageDir, backupDir);
            await emptyDir(this.storageDir);
            this.loginBackupDir = backupDir;
            Logger.info(
                `[channels:wechat:${this.type}] 重新关联：已备份旧凭据 → ${backupDir}，` +
                `并清空 storageDir 以强制走扫码`,
            );
        } catch (e) {
            Logger.error(
                `[channels:wechat:${this.type}] 备份旧凭据失败：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }

    /**
     * 扫码成功：删除旧凭据备份（新凭据已由 SDK 写入 `storageDir`）。
     *
     * 由 `login` 事件触发；异步执行，不阻塞事件传播。
     */
    private async clearBackupAfterSuccess(): Promise<void> {
        const backupDir = this.loginBackupDir;
        if (!backupDir) return;
        this.loginBackupDir = undefined;
        try {
            await remove(backupDir);
            Logger.info(
                `[channels:wechat:${this.type}] 重新关联成功：已清理旧凭据备份`,
            );
        } catch (e) {
            Logger.error(
                `[channels:wechat:${this.type}] 清理旧凭据备份失败：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }

    /**
     * 取消「重新关联」：把备份的旧凭据恢复到 `storageDir`。
     *
     * 由 `stop()` 触发，保证 `orpc.cancelLogin` 之后若走
     * `authenticated === true` → `start()` 分支时，SDK 能从 storageDir 恢复
     * 旧会话（与本文件头 docstring 中的「凭据与存储」一致）。
     */
    private async restoreBackupIfAny(): Promise<void> {
        const backupDir = this.loginBackupDir;
        if (!backupDir) return;
        this.loginBackupDir = undefined;
        try {
            await emptyDir(this.storageDir);
            await copy(backupDir, this.storageDir);
            await remove(backupDir);
            Logger.info(
                `[channels:wechat:${this.type}] 重新关联已取消：旧凭据已恢复`,
            );
        } catch (e) {
            Logger.error(
                `[channels:wechat:${this.type}] 恢复旧凭据失败：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
        }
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
        bot.onMessage((msg) => this.handleIncoming(msg));

        bot.on('login', (creds) => {
            this.authenticated = true;
            this.accountId = creds?.accountId;
            this.emitStatus();
            this.resetPendingQrLogin();
            // 扫码成功：清理重新关联期间的旧凭据备份。
            void this.clearBackupAfterSuccess();
            this.notifyLogin('authenticated');
        });

        bot.on('session:restored', (creds) => {
            this.authenticated = true;
            this.accountId = creds?.accountId;
            this.emitStatus();
            this.resetPendingQrLogin();
            // 注：session:restored 是「从 storageDir 的凭据恢复会话」，
            // 属于「重新关联」修复后**不应命中**的分支（因为凭据已清）。
            // 首次关联或非重新关联场景下正常触发，此时没有 backup，
            // 无需清理。
            this.notifyLogin('authenticated');
        });

        bot.on('session:expired', () => {
            this.authenticated = false;
            this.accountId = undefined;
            this.emitStatus();
            this.notifyLogin('expired');
        });

        bot.on('error', (err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.error = message;
            this.emitStatus();
            Logger.error(
                `[channels:wechat:${this.type}] bot error：${message}`,
            );
            this.notifyError(message);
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

        // 落盘 inbox：这是协议层持久化保证；上层业务（agent 流水线）从该目录读。
        // 路径来自 `channelAgentDir(this.type, 'inbox')`，与业务侧 `agentDir` 无关。
        const inboxPath = join(
            channelAgentDir(this.type, 'inbox'),
            `${envelope.id}.json`,
        );
        void writeFile(inboxPath, JSON.stringify(envelope, null, 2), 'utf8')
            .then(() => {
                this.notifyMessage(envelope);
            })
            .catch((e: unknown) => {
                const message = e instanceof Error ? e.message : String(e);
                Logger.error(
                    `[channels:wechat:${this.type}] 写 inbox 失败：${message}`,
                );
                this.notifyError(message);
            });
    }

    /**
     * 最近缓存消息（旧→新）。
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

        if (typeof envelope.text === 'string' && envelope.text.length > 0) {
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
            // 路径来自 `channelAgentDir(this.type, 'outbox')`，与业务侧 `agentDir` 无关。
            const outboxDir = channelAgentDir(this.type, 'outbox');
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

    // ── 事件上报（直接走 dispatchEvent / dispatchMessage） ────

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
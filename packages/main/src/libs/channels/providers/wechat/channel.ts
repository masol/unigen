// packages/main/src/libs/channels/providers/wechat/channel.ts
/**
 * 微信通道实现（基于 `@wechatbot/wechatbot`）—— v9。
 *
 * 状态字段命名（v7 修正）：
 *   - `loggedIn`（易失）：当前是否在有效会话中；
 *     `session:expired` **只**置此字段为 false，**不影响持久化 linked**。
 *   - `linked`（持久化，在 ChannelConfig 里）：曾经成功过。
 *     **`IChannel` 内部不感知它**；只有 `event/index.ts::dispatchEvent`
 *     在 `login.authenticated` 事件时写 `linked = true`。
 *     例外：`credentials-missing` 事件（见下文）—— 检测到磁盘凭据
 *     已经不可用时，让 event 层写回 `linked=false`。
 *
 * 事件语义（v7）：
 *   - `bot.on('login')`        → loggedIn=true，status=running，notifyLogin('authenticated')
 *   - `bot.on('session:restored')` → loggedIn=true，status=running，notifyLogin('authenticated')
 *   - `bot.on('session:expired')` → loggedIn=false，status=error，notifyLogin('expired')
 *     + dispatch credentials-missing（非主动扫码途中）
 *   - `bot.on('error')`         → 广播 error
 *
 * v8 变更：
 *   - 入站消息处理改为「二进制附件先落盘 → envelope.files 附全路径 →
 *     写 inbox JSON → dispatchMessage」：
 *       * 文本消息不落盘（`msg.type === 'text'` 时不调用 `bot.download`）；
 *       * 二进制消息（image/file/video/voice）经 `bot.download(msg)`
 *         取到 Buffer，保存到 `<agentDir>/inbox/files/<messageId><ext>`，
 *         绝对路径写入 `envelope.files`。
 *   - 附件下载/落盘失败仅日志并继续投递（信封带空 files），不让文本
 *     摘要因此丢失。
 *   - 尽最大努力保证 `handleIncoming` 本身同步返回：实际处理流程
 *     `processIncoming` 是 async 的，但由 `void` 触发（不阻塞 SDK
 *     的 message 处理回调）。
 *
 * 凭据丢失自愈（v9 新增）：
 *
 *   微信 iLink 协议**没有 refresh token 机制**（SDK 文档确认）——session
 *   过期后必须重新扫码。SDK 的行为是：
 *
 *     autoRelogin=true  （默认）→ session:expired 时 SDK 自己
 *       `Cleared all stored credentials and state` + 起新 QR 流程
 *       （这就是历史上 auth 死循环的来源，我们已经把 autoRelogin 改为
 *        仅在"用户主动扫码"路径启用）。
 *
 *     autoRelogin=false → session:expired 时 SDK 只**停 polling**，
 *       emit 事件，**不动 storageDir**（凭据文件仍在磁盘上，但 token
 *       已失效 = 不可用）。
 *
 *   无论哪种配置，都会出现「linked=true 但凭据实际不可用」的失真：
 *     - autoRelogin=true：storageDir 被 SDK 清空；
 *     - autoRelogin=false：文件还在但 token 已死，重启后 `bot.run()`
 *       → `login()` auto-skip → poll 立刻 -14 expired → 死循环。
 *
 *   本文件的两道防线：
 *     1) `start()` 前置 `hasStoredCredentials()` 检查 —— storageDir 空
 *        直接 throw（除非本次是 `getLoginQr` 主动扫码路径
 *        `loginInProgress=true`）；
 *     2) 检测到凭据**不可用**（storageDir 空 / `session:expired` 且非主动
 *        扫码途）时 `dispatchEvent('credentials-missing')` —— 让 event
 *        层写回 `linked=false`，UI 正确展示"未关联"并给出重扫入口。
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
import { copy, emptyDir, ensureDir, remove } from 'fs-extra';
import { randomUUID } from 'node:crypto';
import {
    mkdir, readdir, readFile, rename, writeFile,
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
    /** 易失：当前是否在有效会话中。与持久化 linked 无关。 */
    private loggedIn = false;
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
     * 本次 `start()` 是否由「用户主动扫码（`getLoginQr`）」触发。
     *
     * ⚠ 关键语义：决定给 SDK 传 `autoRelogin`。正常启动路径
     * （应用启动 / `setAgentDir` 后 `reconcile→start`）必须是 false；
     * 否则当凭据不可恢复时，SDK 的 `session:expired` poller 会
     * 不断触发新一轮扫码 —— 日志已确认这是 auth 死循环的来源。
     *
     * 也用于 `start()` 的 `hasStoredCredentials` 检查：
     *   `getLoginQr` 路径必然 storageDir 空（backup 后清空），
     *   跳过检查才允许 SDK 进入 QR 流程。
     */
    private loginInProgress = false;

    /** 重新关联期间旧凭据备份目录（见文件头）。 */
    private loginBackupDir?: string;

    constructor(bootstrap: BootstrapConfig) {
        this.storageDir = bootstrap.storageDir;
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
            const inboxDir = channelAgentDir(this.type, 'inbox');
            const outboxDir = channelAgentDir(this.type, 'outbox');
            await ensureDir(inboxDir);
            await ensureDir(outboxDir);
            await mkdir(this.storageDir, { recursive: true });

            // ⚠ 凭据存在性前置检查（见 hasStoredCredentials 注释）。
            //
            //   - 用户主动扫码路径（loginInProgress=true）：跳过检查，
            //     允许空 storageDir 走 QR（getLoginQr 里刚 backup +
            //     清空过 storageDir）。
            //   - 其它路径（应用启动 / setAgentDir → reconcile → start）：
            //     storageDir 空时直接 throw，不进 SDK 隐式扫码 ——
            //     用户没点「关联新账号」不该扫码。
            if (!this.loginInProgress) {
                const hasCreds = await this.hasStoredCredentials();
                Logger.debug(
                    `[channels:wechat:${this.type}] start(): ` +
                    `hasStoredCredentials=${hasCreds} ` +
                    `(loginInProgress=false)`,
                );
                if (!hasCreds) {
                    // 派发 credentials-missing：让 event 层写 linked=false。
                    // 否则 linked=true 会反复触发 reconcile → start → throw
                    // 的死循环，且 UI 一直显示"已关联"但实际用不了。
                    this.notifyCredentialsMissing(
                        '通道凭据已丢失（storageDir 已空），请重新扫码关联',
                    );
                    throw new Error(
                        '通道凭据已丢失（storageDir 已空），请重新扫码关联',
                    );
                }
            }

            // ⚠ 只有「用户主动扫码」路径（getLoginQr 已置位）才允许
            //   SDK 走 autoRelogin。其它路径：storageDir 有凭据就恢复
            //   session；恢复失败直接让 bot.run() reject，由下面的
            //   catch 收敛为 error —— 不再自愈成扫码循环。
            const autoRelogin = this.loginInProgress;

            Logger.debug(
                `[channels:wechat:${this.type}] start(): ` +
                `autoRelogin=${autoRelogin} ` +
                `(loginInProgress=${this.loginInProgress}, ` +
                `status=${this.status})`,
            );

            const bot = new WeChatBot({
                storage: 'file',
                storageDir: this.storageDir,
                logLevel: 'info',
                autoRelogin,
                botAgent: UnigenBotAgent,
                messageCacheSize: DEFAULT_MESSAGE_CACHE_SIZE,
                loginCallbacks: this.buildLoginCallbacks(),
            });
            this.bot = bot;
            this.attachBotListeners(bot);

            void bot
                .run()
                .then(() => {
                    if (this.bot !== bot) return;
                    Logger.debug(
                        `[channels:wechat:${this.type}] bot.run() resolved：` +
                        `loggedIn=${this.loggedIn} status=${this.status}`,
                    );
                    // ⚠ bot.run() 正常 resolve ≠ session 活着。
                    //
                    //   - stop() 触发的 resolve：this.bot 已被置 null，
                    //     上面 `if (this.bot !== bot) return;` 已跳过。
                    //   - session:expired（autoRelogin=false）触发的
                    //     resolve：SDK 只是**停 polling**，run()/start()
                    //     会正常 resolve。此时 loggedIn 已由 session:expired
                    //     handler 置 false。**不能**把 status 翻回 running
                    //     —— 否则 UI 会从"会话过期"瞬间变回"正在运行"。
                    if (!this.loggedIn) {
                        if (this.status !== 'error') {
                            this.status = 'error';
                            this.error =
                                this.error ??
                                '会话已过期，需要重新扫码关联';
                            this.emitStatus();
                        }
                        return;
                    }
                    this.status = 'running';
                    this.startedAt = this.startedAt ?? Date.now();
                    this.emitStatus();
                    this.startOutboxPolling();
                })
                .catch((e: unknown) => {
                    if (this.bot !== bot) return;
                    const message =
                        e instanceof Error ? e.message : String(e);
                    Logger.debug(
                        `[channels:wechat:${this.type}] bot.run() rejected：${message}`,
                    );
                    this.status = 'error';
                    this.error = message;
                    this.emitStatus();
                    Logger.error(
                        `[channels:wechat:${this.type}] run() 失败：`,
                        e,
                    );
                });
        } catch (e) {
            this.status = 'error';
            this.error = e instanceof Error ? e.message : String(e);
            Logger.debug(
                `[channels:wechat:${this.type}] start() 失败：${this.error}`,
            );
            // 无论如何，start() 失败后 loginInProgress 应清零
            // —— 防止下次 start 意外跳过凭据检查。
            this.loginInProgress = false;
            this.emitStatus();
            throw e;
        }
    }

    async stop(): Promise<void> {
        if (this.status === 'stopped') return;

        this.status = 'stopped';
        this.loggedIn = false;
        this.loginInProgress = false;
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
            Logger.error(`[channels:wechat:${this.type}] stop() 出错：`, e);
        } finally {
            this.bot = null;
            this.accountId = undefined;
            this.emitStatus();
        }

        // 取消「重新关联」→ 恢复旧凭据（保留会话，下次启动可用）
        await this.restoreBackupIfAny();
    }

    /**
     * storageDir 是否还有可用凭据（= 目录非空）。
     *
     * ⚠ SDK 会在 `session:expired` 时把 storageDir 里的会话文件清掉
     *   （autoRelogin=true 模式，日志 `Cleared all stored credentials
     *   and state`）。此时 `linked=true` 仍在 config 里，但
     *   `bot.run()` 一旦被调起来会直接进入 QR 流程 —— 用户没主动
     *   点「关联新账号」却看到大量 `[auth] Requesting QR code`，
     *   这是不预期的。
     *
     * 注意：**autoRelogin=false 时 SDK 不会清 storageDir**，凭据文件
     *   还在磁盘上但 token 已失效 —— 这种情况由 `session:expired` 的
     *   `notifyCredentialsMissing` 处理，本函数兜不住（文件非空）。
     *   两条路径互为正交保险。
     *
     *   由于 `IChannel` 不感知 `linked`（README 约定），本方法在
     *   storageDir 层面做"到底有没有凭据"的磁盘检查，阻断
     *   隐式扫码。
     */
    private async hasStoredCredentials(): Promise<boolean> {
        try {
            const entries = await readdir(this.storageDir);
            return entries.length > 0;
        } catch {
            return false;
        }
    }

    // ── 登录 ────────────────────────────────────────────────

    async getLoginQr(): Promise<string> {
        // 正在运行时拒绝 —— 不要偷偷把正在跑的 bot 干掉
        if (this.status === 'running' || this.status === 'starting') {
            throw new Error('当前会话运行中，请先停止通道再重新关联');
        }

        // 置位：本次 start() 允许 SDK 走 autoRelogin + 空 storageDir 也
        // 跳过凭据检查（backup 之后 storageDir 本来就是空的）。
        this.loginInProgress = true;

        try {
            // 重新关联场景：若 storageDir 已有旧凭据，先备份 + 清空，
            // 强制 SDK 走「扫码」而非「会话恢复」。
            await this.backupStorageBeforeRelogin();

            if (!this.bot) {
                await this.start();
            }
            if (!this.bot) throw new Error('通道启动失败，无法获取二维码');

            const pending = this.pendingQrLogin;
            if (pending) return pending;

            const p = this.createQrWaiter();
            this.pendingQrLogin = p;
            p.then(
                () => this.resetPendingQrLogin(),
                () => this.resetPendingQrLogin(),
            );
            return p;
        } catch (e) {
            // start()/backup 抛错，清掉 flag 避免污染后续正常 start。
            this.loginInProgress = false;
            throw e;
        }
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
        if (this.lastQrUrl) return Promise.resolve(this.lastQrUrl);
        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.qrWaiters = this.qrWaiters.filter(
                    (w) => w.timer !== timer,
                );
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
                this.notifyQr(url);
            },
            onScanned: () => {
                this.notifyLogin('scanned');
            },
            onExpired: () => {
                this.lastQrUrl = undefined;
                const err = new Error('二维码已过期');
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
     * ⚠ 安全保护：**若已有 backupDir**（上次没清干净），先上游保护 ——
     *   直接把 storageDir 里现存的"当前凭据"挪到 backupDir 覆盖会 legacy，
     *   反而可能把一份有效凭据弄丢。
     *   所以在覆盖前：仅当 storageDir **空** 时才重写 backup；
     *   否则拒绝重写并保留现有 backup（说明前一轮有异常）。
     */
    private async backupStorageBeforeRelogin(): Promise<void> {
        if (this.loginBackupDir) return;

        const backupDir = `${this.storageDir}${RELOGIN_BACKUP_SUFFIX}`;

        let hasEntries;
        try {
            hasEntries = (await readdir(this.storageDir)).length > 0;
        } catch {
            hasEntries = false;
        }

        if (!hasEntries) {
            // storageDir 空 → 无需备份，但顺手清理遗留上轮错 backup
            await remove(backupDir).catch(() => undefined);
            return;
        }

        // 若已有 backupDir 残留（上次异常），**不覆写**它（保护旧凭据）
        let backupExists;
        try {
            backupExists = (await readdir(backupDir)).length > 0;
        } catch {
            backupExists = false;
        }
        if (backupExists) {
            Logger.warn(
                `[channels:wechat:${this.type}] 发现遗留 backupDir=${backupDir}，` +
                `保留不动，storageDir 已清空以走扫码；后续 stop() 会恢复 backup`,
            );
            this.loginBackupDir = backupDir;
            await emptyDir(this.storageDir);
            return;
        }

        try {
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
                reject(new Error(
                    `[channels:wechat:${this.type}] 等待 ${kind} 超时`,
                ));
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
            Logger.debug(
                `[channels:wechat:${this.type}] event login：` +
                `accountId=${creds?.accountId}`,
            );
            this.loginInProgress = false;
            this.loggedIn = true;
            // ⚠ status 从 starting → running 的**唯一**入口（login 事件）。
            //   之前这里只置 loggedIn 没改 status，导致 status 永远停在
            //   starting；UI 通过 `starting ∈ runningItems` 把它误展示
            //   为"运行中"，用户描述"从未启动直接跳变到已启动"就是从这来的。
            this.status = 'running';
            this.startedAt = this.startedAt ?? Date.now();
            this.accountId = creds?.accountId;
            this.emitStatus();
            this.resetPendingQrLogin();
            void this.clearBackupAfterSuccess();
            this.notifyLogin('authenticated');
        });

        bot.on('session:restored', (creds) => {
            Logger.debug(
                `[channels:wechat:${this.type}] event session:restored：` +
                `accountId=${creds?.accountId}`,
            );
            this.loginInProgress = false;
            this.loggedIn = true;
            this.status = 'running';
            this.startedAt = this.startedAt ?? Date.now();
            this.accountId = creds?.accountId;
            this.emitStatus();
            this.resetPendingQrLogin();
            this.notifyLogin('authenticated');
        });

        bot.on('session:expired', (...args: unknown[]) => {
            // ⚠ 捕获触发前的 loginInProgress：若此刻为 true，说明用户的
            //   「扫码关联」流程还没走完（SDK 在扫码时旧会话的残留 poll
            //   也可能 -14）。这种情况**不**把 linked 写回 false ——
            //   用户正在做正确的事，别误伤。
            const wasScanning = this.loginInProgress;

            Logger.debug(
                `[channels:wechat:${this.type}] event session:expired：` +
                `wasScanning=${wasScanning} args=` +
                JSON.stringify(args).slice(0, 200),
            );

            this.loginInProgress = false;
            this.loggedIn = false;
            this.accountId = undefined;

            // 非主动扫码途中：会话确实已失效 —— status 直接转 error，
            // 不等 .then()（bot.run() 在 autoRelogin=false 时会正常
            // resolve，但那时再设置会有短暂闪烁；直接设置更稳）。
            if (!wasScanning) {
                this.status = 'error';
                this.error = '微信会话已过期，需要重新扫码关联';
            }

            this.emitStatus();
            this.notifyLogin('expired');

            // ⚠ 微信 iLink 协议无 refresh token（SDK 文档确认）——
            //   session:expired 必须重新扫码才能恢复。
            //
            //   此时凭据文件还在磁盘上（autoRelogin=false 时 SDK 不清
            //   storageDir），但已**不可用**。若不清 linked，下次
            //   reconcile → start → hasStoredCredentials=true →
            //   bot.run() → login() auto-skip → poll 立刻 -14 → 死循环，
            //   且 UI 一直显示"已关联"→ 用户找不到重扫入口。
            //
            //   处理：dispatch credentials-missing → event 层写
            //   linked=false → isEligible 收敛为 false → 用户在下一次
            //   reconcile 时不再被 start；UI 显示"未关联"，点
            //   "关联新账号" 走 QR 即可恢复。
            if (!wasScanning) {
                this.notifyCredentialsMissing(
                    '微信会话已过期，需要重新扫码关联',
                );
            }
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
        // 二进制附件落盘需要 async（bot.download），不进 SDK 的同步回调链。
        void this.processIncoming(msg);
    }

    private async processIncoming(msg: IncomingMessage): Promise<void> {
        try {
            const id = msg.messageId ?? randomUUID();

            // 文本消息不落盘；只有二进制类型才走 download + 写文件。
            const files = msg.type === 'text'
                ? undefined
                : await this.saveIncomingMedia(msg, id);

            const envelope: ChannelIncomingEnvelope = {
                id,
                channelType: this.type,
                userId: msg.userId,
                text: msg.text,
                type: msg.type,
                timestamp:
                    msg.timestamp instanceof Date
                        ? msg.timestamp.getTime()
                        : Date.now(),
                replyToMessageId: msg.quotedMessage?.messageId,
                ...(files && files.length > 0 ? { files } : {}),
            };

            if (msg.messageId) {
                this.messageCache.set(msg.messageId, msg);
                this.messageOrder.push(msg.messageId);
                while (this.messageOrder.length > DEFAULT_MESSAGE_CACHE_SIZE) {
                    const oldest = this.messageOrder.shift();
                    if (oldest) this.messageCache.delete(oldest);
                }
            }

            const inboxPath = join(
                channelAgentDir(this.type, 'inbox'),
                `${envelope.id}.json`,
            );
            await writeFile(
                inboxPath,
                JSON.stringify(envelope, null, 2),
                'utf8',
            );
            this.notifyMessage(envelope);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:wechat:${this.type}] 处理入站消息失败：${message}`,
            );
            this.notifyError(message);
        }
    }

    /**
     * 下载并落盘非文本消息的二进制附件，返回**绝对路径**列表。
     *
     * 落盘策略：
     *   - 目标目录：`<agentDir>/inbox/files/`；
     *   - 文件名：`<messageId><ext>`（用 messageId 保证唯一性，不信任
     *     远端提供的文件名用于 base，避免路径穿越；只从中取扩展名）；
     *   - 扩展名推导：`media.fileName` 的扩展 → 按 `media.type` 兜底
     *     （image=.jpg / video=.mp4 / voice=.silk / file=.bin）。
     *
     * 失败策略：download / 写盘失败**仅日志 + 返回 []**，不让这条
     * 入站消息整体丢失——文本摘要仍会投递。
     */
    private async saveIncomingMedia(
        msg: IncomingMessage,
        messageId: string,
    ): Promise<string[]> {
        const bot = this.bot;
        if (!bot) return [];

        let media: Awaited<ReturnType<WeChatBot['download']>> | undefined;
        try {
            media = await bot.download(msg);
        } catch (e) {
            Logger.warn(
                `[channels:wechat:${this.type}] 下载附件失败 ` +
                `(msg=${messageId}, type=${msg.type})：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            return [];
        }

        const data = (media as { data?: Buffer } | null | undefined)?.data;
        if (!media || !data) return [];

        try {
            const dir = channelAgentDir(this.type, 'inbox', 'files');
            await ensureDir(dir);
            const ext = this.pickMediaExtension({
                type: (media as { type?: string }).type,
                fileName: (media as { fileName?: string }).fileName,
            });
            const filePath = join(dir, `${messageId}${ext}`);
            await writeFile(filePath, data);
            return [filePath];
        } catch (e) {
            Logger.error(
                `[channels:wechat:${this.type}] 保存附件失败 (msg=${messageId})：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            return [];
        }
    }

    /**
     * 推导附件扩展名。
     *   - 优先取 `media.fileName` 的最后一个 `.ext`（只接受
     *     `^\.[A-Za-z0-9]{1,8}$`，避免怪字符 / 路径分隔符）；
     *   - 否则按 `media.type` 兜底。
     */
    private pickMediaExtension(media: {
        type?: string;
        fileName?: string;
    }): string {
        const fileName = media.fileName;
        if (fileName) {
            const dot = fileName.lastIndexOf('.');
            if (dot >= 0 && dot < fileName.length - 1) {
                const ext = fileName.slice(dot);
                if (/^\.[A-Za-z0-9]{1,8}$/.test(ext)) return ext;
            }
        }
        switch (media.type) {
            case 'image':
                return '.jpg';
            case 'video':
                return '.mp4';
            case 'voice':
                return '.silk';
            case 'file':
                return '.bin';
            default:
                return '.bin';
        }
    }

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
            // typing 失败不应阻塞投递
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

    // ── outbox 轮询 ──────────────────────────────────────────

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

    // ── 事件上报 ────────────────────────────────────────────

    private emitStatus(): void {
        Logger.debug(
            `[channels:wechat:${this.type}] emitStatus status=${this.status} ` +
            `loggedIn=${this.loggedIn}`,
        );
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

    /**
     * 派发 credentials-missing 事件（linked → false 的自愈信号）。
     *
     * 时机：
     *   1) `start()` 检测到 storageDir 为空、无法用 SDK 恢复 session；
     *   2) `session:expired`（非用户主动扫码途中）—— 微信 iLink 的
     *      session token 已失效（ret=-14），凭据文件虽在但不可用，
     *      且微信协议无 refresh token 机制（SDK 文档明确），必须
     *      重新扫码。
     *
     * event 层会把 `linked` 写回 false 并广播 channel:error。
     *
     * `void`（fire-and-forget）与其它 notifyXxx 一致；dispatchEvent 内部
     * 的 setLinked 是同步的，throw 到外层时 linked 已经 false。
     */
    private notifyCredentialsMissing(reason: string): void {
        void dispatchEvent(this.type, {
            kind: 'credentials-missing',
            reason,
        });
    }
}
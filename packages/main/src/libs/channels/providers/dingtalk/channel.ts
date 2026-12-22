// packages/main/src/libs/channels/providers/dingtalk/channel.ts
/**
 * 钉钉通道实现（Stream 模式 + OAuth 2.0 Device Flow 扫码关联）。
 *
 * ── 生命周期语义（与飞书/微信对齐）───────────────────────────────────
 *
 * 二维码 / 关联：
 *   - 走钉钉官方 OAuth 2.0 Device Flow：
 *       POST /app/registration/init  → nonce
 *       POST /app/registration/begin → device_code + verification_uri_complete
 *       POST /app/registration/poll  → 轮询，直到 SUCCESS/FAIL/EXPIRED
 *   - 拿到 client_id / client_secret 后落盘为 credentials.json；
 *   - 每次扫码创建一个新应用（钉钉的 Device Flow 不支持增量更新已有应用；
 *     相比之下飞书 registerApp 支持）；旧应用需用户在钉钉开发者后台手动清理。
 *
 *   ⚠ `init` 的 `source` 字段：
 *     钉钉对 `source` 有**白名单校验**（只接受申请过或官方支持的值，如
 *     `openClaw`、`qoderWork`）；传一个未登记的值会导致用户在扫码后
 *     被组织策略拒绝，错误文案为「当前组织无法使用此接入方 / 当前组织
 *     无权访问此来源」。该字段本身是**可选**的，缺省不影响 Device Flow。
 *     因此本实现**不传** `source`；若未来需要定制文案，需按官方指引
 *     联系钉钉小二申请后再启用。
 *
 *   ── poll 状态机（钉钉官方）─────────────────────────────────────
 *
 *     WAITING  → 用户未扫码，继续轮询（重置错误窗口）
 *     SCANNED  → 用户已扫码，授权流程进行中，**继续轮询**；
 *                首次进入时向 UI 广播 login.scanned（灰化二维码 + 提示）。
 *                ⚠ 这是正常中间态，必须不能中断轮询。
 *     SUCCESS  → 授权成功，携带 client_id/client_secret → 落盘 → authenticated
 *     FAIL     → 授权失败（fail_reason 说明原因）→ 抛错
 *     EXPIRED  → device_code 过期 → 抛错 + notifyLogin('expired')
 *     其它     → 未知状态（钉钉未来可能新增），日志完整 pollData + 抛错，
 *                避免黑盒。
 *
 * 会话存活（loggedIn）：
 *   - 使用 `dingtalk-stream` SDK 的 DWClient 建立 WebSocket 长连接；
 *   - `client.connect()` 成功后 status=running / loggedIn=true；
 *   - 与飞书/微信一致：connect() 是长连接 + SDK 自动重连模式，
 *     fire-and-forget，不阻塞 start()；
 *   - 首连失败通过 promise.catch 回写 status=error。
 *
 * 入站消息：
 *   - SDK 推送 TOPIC_ROBOT topic 的机器人消息 → 解析 RobotMessage；
 *   - 缓存 sessionWebhook（每次入站消息携带，有独立有效期），供 send 使用；
 *   - 写 inbox JSON → dispatchMessage；
 *   - 通过 inFlight + messageCache 双保险避免钉钉服务端 60s 重投导致重复处理；
 *   - 收到消息后**立即** socketCallBackResponse ACK（不等业务处理，业务层
 *     负责后续异步投递，本回调不负责回复用户）。
 *
 * 出站消息：
 *   - 使用入站消息的 sessionWebhook（带 x-acs-dingtalk-access-token header）
 *     回复文本消息；
 *   - 通过 DWClient.getAccessToken() 获取 access token（SDK 内部缓存 + 刷新）；
 *   - ⚠ 暂不支持媒体（图片/文件/视频）主动发送 —— 钉钉的 sessionWebhook 只
 *     支持 text/link/markdown/actionCard/feedCard；媒体发送需走 robot API
 *     （需要 robotCode + openConversationId，且要额外 media upload）。
 *     入站媒体消息暂不下载（需 access_token + V1 API 调用）；仅生成文本占位。
 *
 * ⚠ 首次使用前置条件（**非代码可自动解决**）：
 *   1) 钉钉开发者后台 → 创建企业内部应用；
 *   2) 应用能力 → 添加机器人 → 选择 Stream 模式 → 发布；
 *   3) 应用需具备「机器人收发消息」相关权限；
 *   4) 扫码创建的应用（通过 Device Flow）默认应该已配好机器人能力，
 *      如未生效需去开发者后台确认。
 */

import { channelAgentDir } from '$libs/utils/sys/dir.js';
import type {
    ChannelIncomingEnvelope,
    ChannelMessageKind,
    ChannelOutgoingEnvelope,
    ChannelRuntimeInfo,
    ChannelStatusKind,
} from '$types/shared/channels.js';
import {
    DWClient,
    TOPIC_ROBOT,
    type DWClientDownStream,
} from 'dingtalk-stream';
import Logger from 'electron-log/main.js';
import { ensureDir } from 'fs-extra';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BootstrapConfig, IChannel } from '../../api.js';
import { dispatchEvent } from '../../event/index.js';
import { dispatchMessage } from '../../messages/index.js';

/** 钉钉开放平台 device flow 端点基址。 */
const DINGTALK_BASE = 'https://oapi.dingtalk.com';

/** 服务端建议轮询间隔的兜底最小值，防止服务端返回 0/负数导致轮询风暴。 */
const POLL_MIN_INTERVAL_MS = 1000;

/** 外部硬超时：扫码流程的用户侧有效期（device_code 本身 2h，但用户交互 15 分钟足够）。 */
const POLL_EXTERNAL_TIMEOUT_MS = 15 * 60 * 1000;

/** 瞬时错误（网络抖动 / 限流 / 5xx）重试窗口。窗口内继续重试，超出即失败。 */
const POLL_RETRY_WINDOW_MS = 2 * 60 * 1000;

/** 退避上限：连续瞬时错误时，单次等待最多 30s。 */
const POLL_MAX_INTERVAL_MS = 30 * 1000;

const DEFAULT_MESSAGE_CACHE_SIZE = 1000;
const CREDENTIALS_FILE = 'credentials.json';

interface DingTalkCredentials {
    clientId: string;
    clientSecret: string;
}

interface CachedMessage {
    messageId: string;
    userId: string;
    /** 每次入站消息携带的 sessionWebhook，有独立有效期。 */
    sessionWebhook?: string;
    sessionWebhookExpiredTime?: number;
    messageType: string;
    timestamp: number;
    text: string;
    type: ChannelMessageKind;
}

/**
 * 钉钉机器人入站消息结构（JSON.parse(res.data) 后的形态）。
 *
 * 字段参考：open-dingtalk/dingtalk-stream-sdk-nodejs 示例及钉钉官方文档。
 * 只列本实现使用的字段；其余未知字段忽略。
 */
interface DingTalkRobotMessage {
    msgId?: string;
    msgtype: string;
    senderId?: string;
    senderStaffId?: string;
    senderNick?: string;
    createAt?: number;
    conversationType?: '1' | '2';
    sessionWebhook?: string;
    sessionWebhookExpiredTime?: number;

    // 各 msgtype 的负载（部分可选）
    text?: { content?: string };
    content?: Record<string, unknown>;
}

// ── 工具函数 ────────────────────────────────────────────────────────────

/** 支持 abort 的 sleep。abort 时抛出 Error('用户取消')。 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error('用户取消'));
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('用户取消'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

async function postJson(
    url: string,
    body: unknown,
    signal?: AbortSignal,
): Promise<Record<string, unknown>> {
    const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
    });
    if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`HTTP ${resp.status} ${resp.statusText}: ${text}`);
    }
    return (await resp.json()) as Record<string, unknown>;
}

/**
 * 从 richText 消息的 content 中提取纯文本。
 *
 * richText 的 content 结构约定（钉钉文档，可能随版本变动，做防御性解析）：
 *   常见形态：{ richText: [{ text?: string }, { downloadCode?: string, type?: string }, ...] }
 *   也可能直接是 { content: [...] }。
 */
function extractRichText(content: Record<string, unknown> | undefined): string {
    if (!content) return '';
    const parts: string[] = [];
    const tryCollect = (arr: unknown) => {
        if (!Array.isArray(arr)) return;
        for (const el of arr) {
            if (!el || typeof el !== 'object') continue;
            const e = el as {
                text?: unknown;
                type?: unknown;
            };
            if (typeof e.text === 'string' && e.text.length > 0) {
                parts.push(e.text);
            } else if (typeof e.type === 'string') {
                // 非文本段落（如图片）：给占位符
                parts.push(`[${e.type}]`);
            }
        }
    };
    tryCollect(content.richText);
    if (parts.length === 0) tryCollect(content.content);
    return parts.join('').trim();
}

// ── 通道实现 ────────────────────────────────────────────────────────────

export class DingTalkChannel implements IChannel {
    readonly type = 'dingtalk' as const;

    private readonly storageDir: string;
    private status: ChannelStatusKind = 'stopped';
    /** 易失：Stream WS 长连接是否存活。与持久化 linked 无关。 */
    private loggedIn = false;
    private accountId?: string;
    private error?: string;
    private startedAt?: number;
    private lastMessageAt?: number;

    private streamClient: DWClient | null = null;

    private credentials?: DingTalkCredentials;

    private readonly messageCache = new Map<string, CachedMessage>();
    private readonly messageOrder: string[] = [];
    /** 正在处理的 messageId，防服务端 60s 重投导致的重复处理。 */
    private readonly inFlight = new Set<string>();

    // ── Device Flow 相关 ────────────────────────────────
    private loginAbort?: AbortController;
    private pendingQrLogin?: Promise<string>;
    private deviceFlowRunning = false;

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
                throw new Error('尚未关联钉钉应用凭据，请先完成扫码关联。');
            }
            this.credentials = creds;

            await ensureDir(channelAgentDir(this.type, 'inbox'));
            await ensureDir(channelAgentDir(this.type, 'outbox'));

            const streamClient = new DWClient({
                clientId: creds.clientId,
                clientSecret: creds.clientSecret,
                // 默认 debug 走 console.log；生产环境用 electron-log 已足够，
                // 关闭 SDK 自带噪音。
                debug: false,
            });
            this.streamClient = streamClient;

            // 注册机器人消息回调。
            streamClient.registerCallbackListener(TOPIC_ROBOT, (res) => {
                // 立即 ACK，避免 60s 重投。业务层（dispatchMessage）是异步
                // 投递，本回调不负责回复用户。
                try {
                    streamClient.socketCallBackResponse(res.headers.messageId, {
                        ok: true,
                    });
                } catch (e) {
                    Logger.warn(
                        `[channels:dingtalk] socketCallBackResponse 失败：` +
                        `${e instanceof Error ? e.message : String(e)}`,
                    );
                }

                // 异步处理（不阻塞 SDK 回调链）。
                void this.handleIncomingEvent(res);
            });

            // 先置 running 让 UI 看到响应，再 fire-and-forget 触发连接。
            // 与飞书 WSClient.start() 一致：SDK 内部有自动重连，连接失败
            // 只作为"异常态"回写，不用它阻塞 start()。
            this.status = 'running';
            this.loggedIn = true;
            this.startedAt = Date.now();
            this.accountId = creds.clientId;
            this.emitStatus();

            void streamClient
                .connect()
                .then(() => {
                    if (this.streamClient !== streamClient) return;
                    Logger.info('[channels:dingtalk] Stream 长连接建立');
                })
                .catch((err: unknown) => {
                    if (this.streamClient !== streamClient) return;
                    const message =
                        err instanceof Error ? err.message : String(err);
                    Logger.error(
                        `[channels:dingtalk] Stream 首连失败：${message}`,
                    );
                    this.error = message;
                    this.status = 'error';
                    this.loggedIn = false;
                    this.emitStatus();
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
        this.loggedIn = false;
        this.emitStatus();

        // 中断进行中的 device flow（用户取消 / 应用退出）。
        if (this.loginAbort) {
            try {
                this.loginAbort.abort();
            } catch {
                /* ignore */
            }
            this.loginAbort = undefined;
        }
        this.deviceFlowRunning = false;
        this.pendingQrLogin = undefined;

        // 断开 Stream 长连接。
        if (this.streamClient) {
            try {
                this.streamClient.disconnect();
            } catch (e) {
                Logger.error(
                    `[channels:dingtalk] 断开 StreamClient 出错：`,
                    e,
                );
            }
            this.streamClient = null;
        }

        this.messageCache.clear();
        this.messageOrder.length = 0;
        this.inFlight.clear();

        this.accountId = undefined;
        this.emitStatus();
    }

    // ── 登录（扫码关联） ────────────────────────────────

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

        void this.runDeviceFlow(abort, qrResolve, qrReject);

        return qrPromise;
    }

    /**
     * 后台 Device Flow：
     *   1) init → nonce
     *   2) begin → device_code + verification_uri_complete
     *   3) poll → WAITING/SCANNED/SUCCESS/FAIL/EXPIRED
     *
     * 时序契约（与飞书对齐）：
     *   - `qrResolve(url)` 触发后 UI 立刻拿到二维码链接；
     *   - `SCANNED` 首次到达时推一次 `login.scanned`（UI 灰化二维码），
     *     后续重复 SCANNED **不重推**；
     *   - 授权成功后 saveCredentials + notifyLogin('authenticated')；
     *   - 授权取消（abort）→ qrReject（如果 qr 尚未 resolve）；
     *   - 授权过期 / 外部超时 → notifyLogin('expired') + qrReject。
     */
    private async runDeviceFlow(
        abort: AbortController,
        qrResolve: (url: string) => void,
        qrReject: (err: Error) => void,
    ): Promise<void> {
        if (this.deviceFlowRunning) return;
        this.deviceFlowRunning = true;

        try {
            // ── 1) init → nonce ─────────────────────────
            // ⚠ 不传 `source`：该字段在钉钉侧有白名单校验（需申请）。
            //   未登记的值会导致用户在扫码后被组织策略拒绝（提示
            //   「当前组织无权访问此来源 / 当前组织无法使用此接入方」）。
            //   `source` 本身是可选的，缺省完全不影响 Device Flow。
            //   若未来需要定制前端文案，请先联系钉钉小二申请来源标识，
            //   获批后再在此处开启。
            const initData = await postJson(
                `${DINGTALK_BASE}/app/registration/init`,
                {},
                abort.signal,
            );
            if (initData.errcode !== 0) {
                throw new Error(
                    `init 失败：errcode=${String(initData.errcode)} ` +
                    `errmsg=${String(initData.errmsg ?? '')}`,
                );
            }
            const nonce = String(initData.nonce ?? '');
            if (!nonce) throw new Error('init 未返回 nonce');

            // ── 2) begin → device_code + qr url ────────
            const beginData = await postJson(
                `${DINGTALK_BASE}/app/registration/begin`,
                { nonce },
                abort.signal,
            );
            if (beginData.errcode !== 0) {
                throw new Error(
                    `begin 失败：errcode=${String(beginData.errcode)} ` +
                    `errmsg=${String(beginData.errmsg ?? '')}`,
                );
            }
            const deviceCode = String(beginData.device_code ?? '');
            const verificationUri = String(
                beginData.verification_uri_complete ?? '',
            );
            if (!deviceCode || !verificationUri) {
                throw new Error('begin 未返回 device_code 或 verification_uri_complete');
            }

            // 尊重服务端间隔建议；兜底最小 1s、最大收敛。
            const serverIntervalSec =
                Number(beginData.interval) > 0
                    ? Number(beginData.interval)
                    : 5;
            const baseIntervalMs = Math.max(
                serverIntervalSec * 1000,
                POLL_MIN_INTERVAL_MS,
            );

            // 通知二维码就绪。
            qrResolve(verificationUri);
            this.notifyQr(verificationUri);

            Logger.info(
                `[channels:dingtalk] 二维码就绪 (interval=${serverIntervalSec}s)；` +
                `init/begin 完成，开始轮询`,
            );

            // ── 3) poll 循环 ───────────────────────────
            const startedAt = Date.now();
            const hardDeadline = startedAt + POLL_EXTERNAL_TIMEOUT_MS;

            // 连续瞬时错误的观测器：第一次错误开始计时，2 分钟内持续重试，
            // 超出失败。收到一次 WAITING / SCANNED / SUCCESS 即清零。
            let errorWindowStart = 0;
            let currentIntervalMs = baseIntervalMs;

            // 是否已经向 UI 广播过 SCANNED（避免每次轮询都推事件）。
            // WAITING → SCANNED 是单向的（用户不会"取消扫码"），一旦置
            // true 就不再复位。
            let scannedNotified = false;

            // 主循环：每次循环先 sleep 再 poll（对齐示例）。
            while (true) {
                if (abort.signal.aborted) {
                    throw new Error('用户取消');
                }
                if (Date.now() > hardDeadline) {
                    this.notifyLogin('expired');
                    throw new Error('二维码已超时，请重新扫码');
                }

                await sleep(currentIntervalMs, abort.signal);

                if (abort.signal.aborted) {
                    throw new Error('用户取消');
                }

                let pollData: Record<string, unknown>;
                try {
                    pollData = await postJson(
                        `${DINGTALK_BASE}/app/registration/poll`,
                        { device_code: deviceCode },
                        abort.signal,
                    );
                } catch (e) {
                    // 业务侧 abort（用户取消）不视为瞬时错误。
                    if (abort.signal.aborted) {
                        throw new Error('用户取消', { cause: e });
                    }

                    const msg =
                        e instanceof Error ? e.message : String(e);
                    const now = Date.now();
                    if (errorWindowStart === 0) errorWindowStart = now;

                    if (now - errorWindowStart > POLL_RETRY_WINDOW_MS) {
                        throw new Error(`poll 持续失败：${msg}`, { cause: e });
                    }

                    // 指数退避（不改变服务端建议，只拉长本次）。
                    currentIntervalMs = Math.min(
                        currentIntervalMs * 2,
                        POLL_MAX_INTERVAL_MS,
                    );
                    Logger.warn(
                        `[channels:dingtalk] poll 瞬时错误，将在 ${now - errorWindowStart}ms 后继续：${msg}`,
                    );
                    continue;
                }

                // 业务错误码（非 0）。
                if (pollData.errcode !== 0) {
                    const now = Date.now();
                    if (errorWindowStart === 0) errorWindowStart = now;
                    if (now - errorWindowStart > POLL_RETRY_WINDOW_MS) {
                        throw new Error(
                            `poll 返回业务错误：errcode=${String(pollData.errcode)} ` +
                            `errmsg=${String(pollData.errmsg ?? '')}`,
                        );
                    }
                    currentIntervalMs = Math.min(
                        currentIntervalMs * 2,
                        POLL_MAX_INTERVAL_MS,
                    );
                    Logger.warn(
                        `[channels:dingtalk] poll 业务错误，等待后再试：` +
                        `errcode=${String(pollData.errcode)} errmsg=${String(pollData.errmsg ?? '')}`,
                    );
                    continue;
                }

                // 成功响应（errcode === 0）：重置节奏与错误窗口。
                // 无论后续 status 是什么，都证明服务端能正常响应，
                // 因此瞬时错误的重试窗口从头计时。
                errorWindowStart = 0;
                currentIntervalMs = baseIntervalMs;

                const status = String(pollData.status ?? '');

                if (status === 'WAITING') {
                    // 用户尚未扫码，等下一轮。
                    continue;
                }

                if (status === 'SCANNED') {
                    // 用户已扫码，钉钉正在创建 / 授权应用；继续轮询。
                    // 首次进入时通知 UI（灰化二维码 + 提示"已扫码"），
                    // 后续不重复推送。
                    if (!scannedNotified) {
                        scannedNotified = true;
                        this.notifyLogin('scanned');
                        Logger.info(
                            '[channels:dingtalk] 用户已扫码，等待授权完成…',
                        );
                    }
                    continue;
                }

                if (status === 'SUCCESS') {
                    const clientId = String(pollData.client_id ?? '');
                    const clientSecret = String(
                        pollData.client_secret ?? '',
                    );
                    if (!clientId || !clientSecret) {
                        throw new Error('poll 成功但未返回 client_id / client_secret');
                    }

                    // 若在 poll 完成前已被取消，丢弃凭据。
                    if (
                        abort.signal.aborted ||
                        this.loginAbort !== abort
                    ) {
                        Logger.info(
                            '[channels:dingtalk] 授权完成时已被取消，丢弃凭据',
                        );
                        return;
                    }

                    const next: DingTalkCredentials = {
                        clientId,
                        clientSecret,
                    };
                    await this.saveCredentials(next);
                    this.credentials = next;
                    this.accountId = next.clientId;

                    Logger.info(
                        `[channels:dingtalk] 应用已授权：` +
                        `client_id=${next.clientId.slice(0, 12)}...`,
                    );

                    this.pendingQrLogin = undefined;
                    this.loginAbort = undefined;
                    this.deviceFlowRunning = false;

                    this.notifyLogin('authenticated');
                    return;
                }

                if (status === 'FAIL') {
                    throw new Error(
                        `授权失败：${String(pollData.fail_reason ?? 'unknown')}`,
                    );
                }

                if (status === 'EXPIRED') {
                    this.notifyLogin('expired');
                    throw new Error('二维码已过期，请重新发起关联');
                }

                // 未知状态：可能是钉钉新增了状态（如 INVALID 等），
                // 无法安全推断语义，只能终止并把完整 pollData 打出来，
                // 便于日后排查而不是黑盒失败。
                Logger.error(
                    '[channels:dingtalk] poll 返回未知状态：' +
                    JSON.stringify(pollData),
                );
                throw new Error(`未知的 poll 状态：${status || '(empty)'}`);
            }
        } catch (e) {
            this.pendingQrLogin = undefined;
            this.loginAbort = undefined;
            this.deviceFlowRunning = false;

            const msg = e instanceof Error ? e.message : String(e);

            // 用户取消：静默处理（UI 已感知，无需 notifyError）。
            if (msg === '用户取消') {
                Logger.info('[channels:dingtalk] 用户取消扫码关联');
                qrReject(new Error('用户取消'));
                return;
            }

            // 二维码过期 / 外部超时：UI 层面提示"重新关联"。
            if (msg.includes('过期') || msg.includes('超时')) {
                Logger.info(`[channels:dingtalk] 扫码关联终止：${msg}`);
                qrReject(new Error(msg));
                return;
            }

            Logger.error(`[channels:dingtalk] 扫码关联失败：${msg}`);
            this.notifyError(msg);
            qrReject(new Error(msg));
        }
    }

    // ── 凭据持久化 ──────────────────────────────────────

    private async loadCredentials(): Promise<DingTalkCredentials | null> {
        const path = join(this.storageDir, CREDENTIALS_FILE);
        try {
            const raw = await readFile(path, 'utf8');
            const parsed = JSON.parse(raw) as Partial<DingTalkCredentials>;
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

    private async saveCredentials(
        creds: DingTalkCredentials,
    ): Promise<void> {
        await ensureDir(this.storageDir);
        const path = join(this.storageDir, CREDENTIALS_FILE);
        await writeFile(path, JSON.stringify(creds, null, 2), 'utf8');
    }

    // ── 入站 ────────────────────────────────────────────

    private async handleIncomingEvent(
        res: DWClientDownStream,
    ): Promise<void> {
        const messageId = res.headers.messageId;

        // 防事件重推 / 并发处理。
        if (this.inFlight.has(messageId) || this.messageCache.has(messageId)) {
            Logger.debug(
                `[channels:dingtalk] 重复消息 messageId=${messageId}，忽略`,
            );
            return;
        }

        this.inFlight.add(messageId);
        try {
            const rawData =
                typeof res.data === 'string'
                    ? res.data
                    : JSON.stringify(res.data);
            let msg: DingTalkRobotMessage;
            try {
                msg = JSON.parse(rawData) as DingTalkRobotMessage;
            } catch (e) {
                Logger.warn(
                    `[channels:dingtalk] 解析 RobotMessage 失败 (msgId=${messageId})：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
                return;
            }

            const userId = msg.senderStaffId ?? msg.senderId ?? '';
            if (!userId) {
                Logger.warn(
                    `[channels:dingtalk] 消息缺少 senderId，忽略 msgId=${messageId}`,
                );
                return;
            }

            this.lastMessageAt = Date.now();

            let text = '';
            let kind: ChannelMessageKind = 'text';
            const msgtype = msg.msgtype || 'unknown';

            switch (msgtype) {
                case 'text': {
                    text = msg.text?.content ?? '';
                    kind = 'text';
                    break;
                }
                case 'picture': {
                    text = '[图片]';
                    kind = 'image';
                    break;
                }
                case 'audio': {
                    text = '[语音]';
                    kind = 'voice';
                    break;
                }
                case 'video': {
                    text = '[视频]';
                    kind = 'video';
                    break;
                }
                case 'file': {
                    const fn =
                        typeof msg.content?.fileName === 'string'
                            ? msg.content.fileName
                            : undefined;
                    text = fn ? `[文件: ${fn}]` : '[文件]';
                    kind = 'file';
                    break;
                }
                case 'richText': {
                    text = extractRichText(msg.content);
                    kind = 'text';
                    break;
                }
                default: {
                    text = `[${msgtype}]`;
                    kind = 'text';
                }
            }

            const ts = Number(msg.createAt);
            const timestamp =
                Number.isFinite(ts) && ts > 0
                    ? ts < 1e12
                        ? ts * 1000
                        : ts
                    : Date.now();

            const envelope: ChannelIncomingEnvelope = {
                id: messageId,
                channelType: this.type,
                userId,
                ...(msg.senderNick
                    ? { userName: msg.senderNick }
                    : {}),
                text,
                type: kind,
                timestamp,
                // 钉钉机器人回调不在 headers 中带父子 message id；
                // 用户回复引用的目标是当前消息本身（为后续 send 准备）。
            };

            // 缓存供 send() 与 getRecentMessages() 使用。
            this.messageCache.set(messageId, {
                messageId,
                userId,
                sessionWebhook: msg.sessionWebhook,
                sessionWebhookExpiredTime: msg.sessionWebhookExpiredTime,
                messageType: msgtype,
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
                    `[channels:dingtalk] 写 inbox JSON 失败 (msg=${messageId})：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
            }

            this.notifyMessage(envelope);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels:dingtalk] 处理入站消息失败 (msg=${messageId})：${message}`,
            );
            this.notifyError(message);
        } finally {
            this.inFlight.delete(messageId);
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
        const streamClient = this.streamClient;
        if (!streamClient) throw new Error('通道未运行');

        const target = this.resolveSendTarget(envelope);
        if (!target) {
            throw new Error(
                `找不到回复目标会话（userId=${envelope.userId}）`,
            );
        }
        if (!target.sessionWebhook) {
            throw new Error(
                `目标消息缺少 sessionWebhook（messageId=${target.messageId}）`,
            );
        }

        // sessionWebhook 有独立有效期；过期后无法再回复。
        if (
            target.sessionWebhookExpiredTime &&
            Date.now() > target.sessionWebhookExpiredTime
        ) {
            throw new Error('会话 sessionWebhook 已过期，无法回复');
        }

        let accessToken: string;
        try {
            accessToken = await streamClient.getAccessToken();
        } catch (e) {
            throw new Error(
                `获取 access token 失败：` +
                `${e instanceof Error ? e.message : String(e)}`,
                { cause: e }
            );
        }
        if (!accessToken) {
            throw new Error('access token 为空');
        }

        if (
            typeof envelope.text === 'string' &&
            envelope.text.length > 0
        ) {
            await this.postToWebhook(target.sessionWebhook, accessToken, {
                msgtype: 'text',
                text: { content: envelope.text },
            });
        }

        // ⚠ 媒体主动发送暂不支持（详见文件头）。仅告警、不中断文本投递。
        if (envelope.media) {
            Logger.warn(
                '[channels:dingtalk] 媒体附件发送暂不支持（sessionWebhook ' +
                '只支持 text/link/markdown/actionCard/feedCard），已跳过',
            );
        }
    }

    private resolveSendTarget(
        envelope: ChannelOutgoingEnvelope,
    ): CachedMessage | null {
        if (envelope.replyToMessageId) {
            const m = this.messageCache.get(envelope.replyToMessageId);
            if (m) return m;
            // 缓存 miss：无法拿到 sessionWebhook；钉钉无法仅凭 messageId
            // 复用 webhook，必须报错。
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

    private async postToWebhook(
        url: string,
        accessToken: string,
        body: unknown,
    ): Promise<void> {
        const resp = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-acs-dingtalk-access-token': accessToken,
            },
            body: JSON.stringify(body),
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            throw new Error(
                `POST sessionWebhook 失败 status=${resp.status}: ${text}`,
            );
        }
        // 尝试解析业务返回；老 API 用 errcode，新 API 用 { success, ... }。
        const json = (await resp.json().catch(() => ({}))) as {
            errcode?: number;
            errmsg?: string;
        };
        if (json.errcode !== undefined && json.errcode !== 0) {
            throw new Error(
                `钉钉返回错误 errcode=${json.errcode}: ${json.errmsg ?? 'unknown'}`,
            );
        }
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
                throw new Error(`[channels:dingtalk] 未知命令：${command}`);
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
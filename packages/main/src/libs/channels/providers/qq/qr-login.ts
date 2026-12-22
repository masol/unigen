// packages/main/src/libs/channels/providers/qq/qr-login.ts
/**
 * QQ 扫码登录流程（基于 `@tencent-connect/qqbot-connector`）。
 *
 * 职责边界（高内聚）：
 *   - 本模块**只**负责一次扫码流程的生命周期（启动 / 取消 / 超时）；
 *   - 不 import `dispatchEvent`（事件上报由外层 `QQChannel` 通过回调转接）；
 *   - 不感知 QQChannel 的 bot / messageCache / loggedIn；
 *   - 通过 4 个回调向外报告进度（二维码就绪 / 过期 / 授权成功 / 错误）。
 *
 * 时序契约（与飞书 / 微信 / 钉钉对齐）：
 *   - `start()` 返回「二维码 URL 就绪」的 Promise；
 *   - `onQrExpired` **不** reject 上述 Promise：connector 会自动刷新并
 *     继续轮询，本模块只通过 `callbacks.onExpired` 通知 UI 提示；
 *   - `onSuccess([creds])` → 落盘凭据 → `callbacks.onAuthenticated(creds)`；
 *   - `onFailure(err)` → 用户取消 / 授权失败 → reject 上述 Promise；
 *   - 外部超时（`POLL_EXTERNAL_TIMEOUT_MS`）→ abort + reject。
 *
 * 取消：
 *   双保险（abort signal + connector 返回的 stop 句柄），避免 connector
 *   内部轮询无法退出。
 */
import Logger from 'electron-log/main.js';
import { POLL_EXTERNAL_TIMEOUT_MS } from './constants.js';
import { saveCredentials } from './credentials.js';
import type { QQCredentials } from './types.js';

/** 扫码流程向外报告的一组回调。 */
export interface QrLoginCallbacks {
    /** 二维码 URL 就绪（首次 & connector 自动刷新都会触发）。 */
    onQr: (url: string) => void;
    /** 二维码过期 → connector 即将自动刷新（仅 UI 提示用）。 */
    onExpired: () => void;
    /** 授权成功 + 凭据落盘完成。 */
    onAuthenticated: (creds: QQCredentials) => void;
    /** 真正的错误（用户主动取消除外）。 */
    onError: (message: string) => void;
}

/**
 * 扫码登录会话管理器。
 *
 * 状态机：
 *   - idle  → `running=false`，`pendingUrl=undefined`
 *   - busy  → `running=true`，`pendingUrl=<二维码 URL Promise>`
 *
 * `start()` 幂等：busy 时返回同一个 `pendingUrl`。
 * `cancel()` 幂等：idle 时无操作。
 */
export class QrLoginRunner {
    private abort?: AbortController;
    private qrStop?: () => void;
    private running = false;
    private pendingUrl?: Promise<string>;

    constructor(
        private readonly storageDir: string,
        private readonly callbacks: QrLoginCallbacks,
    ) { }

    /** 当前是否有扫码流程在跑。 */
    isRunning(): boolean {
        return this.running;
    }

    /**
     * 启动扫码流程。返回二维码 URL 就绪的 Promise。
     *
     * 若已有流程在跑，直接返回同一个 Promise（幂等）。
     */
    start(): Promise<string> {
        if (this.pendingUrl) return this.pendingUrl;

        const abort = new AbortController();
        this.abort = abort;

        let urlResolve!: (url: string) => void;
        let urlReject!: (err: Error) => void;
        const urlPromise = new Promise<string>((resolve, reject) => {
            urlResolve = resolve;
            urlReject = reject;
        });
        this.pendingUrl = urlPromise;

        void this.run(abort, urlResolve, urlReject);
        return urlPromise;
    }

    /**
     * 取消进行中的扫码流程。
     *
     * 双保险：
     *   1) `abort.abort()` — SDK 收到 signal 后停止轮询；
     *   2) connector 返回的 `stop()` — 直接结束内部循环。
     */
    cancel(): void {
        if (this.abort) {
            try {
                this.abort.abort();
            } catch {
                /* ignore */
            }
            this.abort = undefined;
        }
        if (this.qrStop) {
            try {
                this.qrStop();
            } catch {
                /* ignore */
            }
            this.qrStop = undefined;
        }
    }

    // ── 内部 ───────────────────────────────────────────────────

    private async run(
        abort: AbortController,
        urlResolve: (url: string) => void,
        urlReject: (err: Error) => void,
    ): Promise<void> {
        if (this.running) return;
        this.running = true;

        // 外部超时兜底：确保长时间无响应一定终止。
        const externalTimer = setTimeout(() => {
            if (abort.signal.aborted) return;
            try {
                abort.abort();
            } catch {
                /* ignore */
            }
            if (this.qrStop) {
                try {
                    this.qrStop();
                } catch {
                    /* ignore */
                }
            }
        }, POLL_EXTERNAL_TIMEOUT_MS);

        // 观测二维码是否已展示过：用于区分「首次展示」和「connector 自动
        // 刷新」。onQrExpired 之后 connector 会自动刷新并再次触发
        // onQrDisplayed，我们需要同步更新 UI，避免用户拿旧码扫描。
        let urlDelivered = false;

        try {
            const { startQrConnect } = await import(
                '@tencent-connect/qqbot-connector'
            );

            // 通过 Promise 桥接 connector 的回调生命周期。
            await new Promise<void>((resolve) => {
                const stop = startQrConnect(
                    {
                        onQrDisplayed: (url: string) => {
                            if (abort.signal.aborted) return;
                            if (!urlDelivered) {
                                urlDelivered = true;
                                urlResolve(url);
                                this.callbacks.onQr(url);
                                Logger.info(
                                    `[channels:qq] 二维码就绪（外部超时 ` +
                                    `${POLL_EXTERNAL_TIMEOUT_MS / 1000}s）`,
                                );
                            } else {
                                // connector 自动刷新：推新 URL 覆盖 UI
                                this.callbacks.onQr(url);
                                Logger.info('[channels:qq] 二维码已自动刷新');
                            }
                        },
                        onQrExpired: () => {
                            // connector 内部会自动刷新并继续轮询；此回调
                            // 仅用于 UI 提示「二维码过期，正在刷新…」。
                            this.callbacks.onExpired();
                            Logger.info(
                                '[channels:qq] 二维码已过期，connector 将自动刷新',
                            );
                        },
                        onSuccess: (credentials) => {
                            // 当前长度恒为 1；按数组首元素处理，同时保留
                            // 数组形态以便日后多机器人扩展。
                            void this.handleSuccess(credentials, abort)
                                .then(() => resolve())
                                .catch((e: unknown) => {
                                    const msg =
                                        e instanceof Error
                                            ? e.message
                                            : String(e);
                                    Logger.error(
                                        `[channels:qq] 扫码成功但落盘凭据失败：${msg}`,
                                    );
                                    urlReject(new Error(`保存凭据失败：${msg}`));
                                    resolve();
                                });
                        },
                        onFailure: (err: Error) => {
                            const msg = err?.message ?? String(err);
                            // 用户取消：abort 后 connector 会以取消类失败结束，
                            // UI 侧已感知，无需额外 broadcast。
                            if (abort.signal.aborted) {
                                Logger.info('[channels:qq] 用户取消扫码绑定');
                                urlReject(new Error('用户取消'));
                                resolve();
                                return;
                            }
                            Logger.error(
                                `[channels:qq] 扫码绑定失败：${msg}`,
                            );
                            this.callbacks.onError(msg);
                            urlReject(new Error(msg));
                            resolve();
                        },
                    },
                    {
                        displayQrCodeToConsole: false,
                        signal: abort.signal,
                    },
                );
                this.qrStop = stop;
            });
        } catch (e) {
            // 动态 import 失败 / 首次调用异常。
            const msg = e instanceof Error ? e.message : String(e);
            if (!abort.signal.aborted) {
                Logger.error(`[channels:qq] startQrConnect 抛出：${msg}`);
                this.callbacks.onError(msg);
                urlReject(new Error(msg));
            } else {
                urlReject(new Error('用户取消'));
            }
        } finally {
            clearTimeout(externalTimer);
            this.pendingUrl = undefined;
            this.abort = undefined;
            this.qrStop = undefined;
            this.running = false;
        }
    }

    /**
     * 扫码成功回调的真实业务：
     *   1) 校验凭据完整性；
     *   2) 校验本次授权是否已过期（用户取消场景）；
     *   3) 落盘凭据；
     *   4) 通过 `onAuthenticated` 回调把凭据交给外层（QQChannel）。
     *
     * 若「已被取消」只丢弃不抛错——取消是正常状态，不应污染调用方 catch。
     */
    private async handleSuccess(
        credentials: Array<{ appId: string; appSecret: string }>,
        abort: AbortController,
    ): Promise<void> {
        const first = credentials[0];
        if (!first || !first.appId || !first.appSecret) {
            throw new Error('扫码成功但未返回 appId / appSecret');
        }
        if (abort.signal.aborted || this.abort !== abort) {
            Logger.info('[channels:qq] 授权完成时已被取消，丢弃凭据');
            return;
        }

        const next: QQCredentials = {
            appId: first.appId,
            appSecret: first.appSecret,
        };
        await saveCredentials(this.storageDir, next);
        Logger.info(
            `[channels:qq] 绑定成功：appId=${next.appId.slice(0, 8)}...`,
        );
        this.callbacks.onAuthenticated(next);
    }
}
// packages/main/src/libs/channels/event/index.ts
/**
 * 通道**控制事件**统一处理入口（v9）。
 *
 * 与 `messages/index.ts::dispatchMessage` 的分工：
 *   - `dispatchMessage`：入站消息业务（envelope 级语义）；
 *   - `dispatchEvent`：控制事件（status / qr / login / error）。
 *
 * ⚠ `linked`（持久化）语义 —— 见 `types/shared/channels.ts` 文件头。
 *
 * 关键：**`login.state === 'expired'` 不写 `linked = false`**。
 *   凭据过期 ≠ 从未关联。过期由 `IChannel` 内部把 runtime `loggedIn`
 *   置 false、广播 status 事件、让 UI 提示用户重新关联 —— 但 `linked`
 *   永远是 true。这样下次启动仍会尝试恢复凭据（SDK 也许会 refresh
 *   成功），不会自废武功。
 *
 * 唯一把 `linked` 从 false → true 的地方：`login.state === 'authenticated'`
 * （用户真的扫上了）。**没有**任何地方把 `linked` 从 true → false
 * （除非未来实现「主动解除关联」业务）。
 *
 * v9：`login.authenticated` 写 `linked=true` 后主动 `reconcile` ——
 *   扫码成功后通道内部已 `running`（`getLoginQr` 里 `start()` → `bot.run()`）；
 *   但配置视角下 `linked && agentDir` 才算 eligible。首次关联时
 *   `agentDir` 尚未设置，必须由 `reconcile` 让通道收敛回 `stopped`，
 *   否则会出现「未选择项目却已启动」的不一致状态。
 */

import { configService } from '$libs/store/index.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import type {
    ChannelConfig,
    ChannelErrorEvent,
    ChannelEvent,
    ChannelLoginEvent,
    ChannelQrEvent,
    ChannelType,
} from '$types/shared/channels.js';
import Logger from 'electron-log/main.js';

export async function dispatchEvent(
    type: ChannelType,
    event: ChannelEvent,
): Promise<void> {
    try {
        switch (event.kind) {
            case 'status': {
                broadcast({
                    name: 'channel:status',
                    srcId: -1,
                    payload: event.runtime,
                });
                break;
            }
            case 'qr': {
                const payload: ChannelQrEvent = { type, url: event.url };
                broadcast({ name: 'channel:qr', srcId: -1, payload });
                break;
            }
            case 'login': {
                const payload: ChannelLoginEvent = {
                    type,
                    state: event.state,
                    retry: event.retry,
                };
                broadcast({ name: 'channel:login', srcId: -1, payload });

                // 唯一写 linked 的位置：真扫上了。
                // 其他 state（scanned / expired / need-code）不动 linked。
                if (event.state === 'authenticated') {
                    setLinked(type, true);

                    // 状态收敛：扫码成功后通道内部已经处于 running
                    // （`getLoginQr` 里的 `start()` → `bot.run()` 拉起），
                    // 但按语义 `linked && agentDir` 才允许运行：
                    //   - 已绑定项目 → reconcile 是 no-op（保持 running）；
                    //   - 未绑定项目 → reconcile 会 stop（首次关联场景）。
                    //
                    // 用动态 import 避免顶层循环依赖：
                    //   appLife → ChannelManager → WeChatChannel → event
                    void (async () => {
                        try {
                            const { appLife } = await import(
                                '$libs/utils/tapable/applife.js'
                            );
                            await appLife.channels.reconcile(type);
                        } catch (e) {
                            Logger.error(
                                `[channels:event] login.authenticated 后 reconcile(${type}) 失败：` +
                                `${e instanceof Error ? e.message : String(e)}`,
                            );
                        }
                    })();
                }
                // 重要：'expired' 不写 linked=false。
                // 凭据过期是运行期事件；linked 语义是「曾经关联过」。
                // 若这里错写 false，下次启动永远救不回来（原 bug）。
                break;
            }
            case 'error': {
                const payload: ChannelErrorEvent = { type, error: event.error };
                broadcast({ name: 'channel:error', srcId: -1, payload });
                break;
            }
        }
    } catch (e) {
        Logger.error(
            `[channels:event] 处理 ${type} ${event.kind} 事件出错：${e instanceof Error ? e.message : String(e)
            }`,
        );
    }
}

/** 持久化 linked=true（保留已有的 agentDir 字段）。 */
function setLinked(type: ChannelType, linked: boolean): void {
    try {
        const prev = configService().getChannel(type);
        const next: ChannelConfig = {
            type,
            linked,
            ...(prev?.agentDir ? { agentDir: prev.agentDir } : {}),
        };
        configService().setChannel(next);
    } catch (e) {
        Logger.error(
            `[channels:event] 写入 ${type} linked=${linked} 失败：${e instanceof Error ? e.message : String(e)
            }`,
        );
    }
}
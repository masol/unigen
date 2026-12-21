// packages/main/src/libs/channels/event/index.ts
/**
 * 通道**控制事件**统一处理入口（v6）。
 *
 * 与 `messages/index.ts::dispatchMessage` 的分工：
 *   - `dispatchMessage`：入站消息业务（envelope 级语义）；
 *   - `dispatchEvent`：控制事件（status / qr / login / error）。
 *
 * 由 `IChannel` 实现内部直接调用，不再经过 Manager 转发。
 *
 * 职责：
 *   1) 广播对应的 channels 事件给渲染进程（`channel:status/qr/login/error`）；
 *   2) 生命周期持久化点：
 *        - `login.state === 'authenticated'` → 写入 `ChannelConfig.authenticated=true`；
 *        - `login.state === 'expired'`        → 写入 `ChannelConfig.authenticated=false`。
 *
 * 注意：
 *   - **不**做业务决策；业务动作（例如"登录成功后自动 start"、"会话过期后
 *     stop"）应由后续扩展在相应分支补充，不要在没有确认需求前加入。
 *   - 写入 `ChannelConfig` 时保持完整结构（不丢失已有的 `agentDir` 字段）。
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

/** 控制事件统一入口。fire-and-forget 友好（内部 try-catch）。 */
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
                if (event.runtime.status === 'running') {
                    // TODO(业务扩展)：通道进入 running 后的业务处理。
                }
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
                if (event.state === 'authenticated') {
                    setAuthenticated(type, true);
                } else if (event.state === 'expired') {
                    setAuthenticated(type, false);
                }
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

/** 持久化 `authenticated`（保留已有的 `agentDir` 字段）。 */
function setAuthenticated(type: ChannelType, authenticated: boolean): void {
    try {
        const prev = configService().getChannel(type);
        const next: ChannelConfig = {
            type,
            authenticated,
            ...(prev?.agentDir ? { agentDir: prev.agentDir } : {}),
        };
        configService().setChannel(next);
    } catch (e) {
        Logger.error(
            `[channels:event] 写入 ${type} authenticated=${authenticated} 失败：${e instanceof Error ? e.message : String(e)
            }`,
        );
    }
}
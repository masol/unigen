// packages/main/src/libs/channels/messages/index.ts
/**
 * 通道**入站消息**业务处理占位实现。
 *
 * 分层（v6）：
 *   - `IChannel` 收到消息后直接调用 `dispatchMessage(type, envelope)`；
 *   - 本模块是"业务侧"实现：读 inbox / 写 outbox / 调用 agent 流水线等；
 *     当前为占位，由使用者后续实现。
 *
 * 为什么单独成模块：
 *   - 使 `manager` / `IChannel` 与"消息业务逻辑"解耦；
 *   - 便于在未来将本目录替换为 pipeline / 或引入 DI；
 *   - 避免 `IChannel` 反向依赖 agent / tooldb / coderuntime … 造成环。
 *
 * 约定：
 *   - 必须**快速返回**（不得抛错）：内部做即时处理；重活（如调用 agent）
 *     应由内部异步任务承担；
 *   - **单一入口**：所有通道类型的入站消息都走此函数（按 `type` 分发）。
 *   - 与 `event/index.ts::dispatchEvent` 的分工：
 *       * `dispatchMessage`：入站消息业务（envelope 级语义）；
 *       * `dispatchEvent`：控制事件（status / qr / login / error）。
 */

import type {
    ChannelIncomingEnvelope,
    ChannelType,
} from '$types/shared/channels.js';
import Logger from 'electron-log/main.js';

/** 入站消息统一入口。 */
export async function dispatchMessage(
    type: ChannelType,
    envelope: ChannelIncomingEnvelope,
): Promise<void> {
    try {
        // TODO(使用者实现)：按通道类型路由到具体实现。
        // 建议目录结构：
        //   packages/main/src/libs/channels/messages/<type>/handler.ts
        // 并将其在此处按 `type` 分发：
        //   case 'wechat': return handleWeChatMessage(envelope);
        //
        // 当前仅打印，便于验证事件链路是否贯通。
        Logger.info(
            `[channels/messages] 入站消息 (${type}) ` +
            `id=${envelope.id} user=${envelope.userId} ` +
            `type=${envelope.type} text=${JSON.stringify(
                envelope.text.slice(0, 80),
            )}`,
        );
    } catch (e) {
        Logger.error(
            `[channels/messages] 处理 ${type} 入站消息出错：${e instanceof Error ? e.message : String(e)
            }`,
        );
    }
}
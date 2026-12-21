// packages/main/src/libs/channels/messages/index.ts
/**
 * 通道消息处理器占位实现。
 *
 * 分层：
 *   - `channels/manager.ts` 接收通道 `emit` 的 `ChannelEvent`，
 *     分流出 `message` 事件后**直接**调用本模块 `dispatchChannelEvent`；
 *   - 本模块是"业务侧"实现字节：读取 inbox / 写入 outbox / 调用 agent
 *     流水线等；**本文件当前为占位**，由使用者后续实现。
 *
 * 为什么单独成模块：
 *   - 使 `manager` 与"消息业务逻辑"解耦 —— manager 只做接线；
 *   - 便于在未来将本目录替换为 pipeline / 或引入 DI；
 *   - 避免 `manager` 反向依赖 agent / tooldb / coderuntime … 造成环。
 *
 * 约定：
 *   - `dispatchChannelEvent(type, event)` 必须**快速返回**（不得抛错）。
 *     内存中做即时处理；重活（如调用 agent）应由内部异步任务承担。
 *   - 全局唯一入口。目前仅支持 `kind === 'message'`；其它事件类型的
 *     处理（登录、错误）由 manager 直接 broadcast，不进本模块。
 */

import type { ChannelEvent, ChannelType } from '$types/shared/channels.js';
import Logger from 'electron-log/main.js';

/** 消息处理器（可后续扩展为 pipeline）。当前占位。 */
export async function dispatchChannelEvent(
    type: ChannelType,
    event: ChannelEvent,
): Promise<void> {
    if (event.kind !== 'message') {
        // manager 已对非消息事件做 broadcast / 状态处理；此处只保底记录。
        Logger.debug(
            `[channels/messages] 非 message 事件被忽略 (${type} / ${event.kind})`,
        );
        return;
    }

    // TODO(使用者实现)：按通道类型路由到具体实现。
    // 建议目录结构：
    //   packages/main/src/libs/channels/messages/<type>/handler.ts
    // 并将其在此处按 `type` 分发：
    //   case 'wechat': return handleWeChatMessage(event.envelope);
    //
    // 当前仅打印，便于验证事件链路是否贯通。
    Logger.info(
        `[channels/messages] 入站消息 (${type}) ` +
        `id=${event.envelope.id} user=${event.envelope.userId} ` +
        `type=${event.envelope.type} text=${JSON.stringify(event.envelope.text.slice(0, 80))}`,
    );
}
// packages/main/src/libs/channels/messages/index.ts
/**
 * 通道**入站消息**业务处理（v11）。
 *
 * 职责边界：
 *   - `IChannel` 只负责通路：收消息、落盘二进制附件、组装 envelope、调用本模块；
 *   - 本模块负责业务编排：读取通道配置的 `agentDir` → 按需打开项目 →
 *     通过 crpc `sendmessage` 把消息投递给项目；
 *   - 投递成功后**不再回复用户**：任务结束时由项目侧主动调用
 *     `channel.send` 通知用户；
 *   - 仅当无法投递（未绑定项目 / 打开项目失败 / sendmessage 失败）时，
 *     通过通道回复用户一条错误消息。
 *
 * 约定：
 *   - 必须快速返回（内部异步处理，不阻塞 SDK 回调）；
 *   - 不得抛出未捕获异常。
 */

import { projectManager } from '$libs/project/manager.js';
import { configService } from '$libs/store/index.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import { crpc_call } from '$libs/utils/ui/crpc.js';
import { sendMessagePayloadSchema } from '$types/shared/api/crpc.js';
import type {
    ChannelIncomingEnvelope,
    ChannelOutgoingEnvelope,
    ChannelType,
} from '$types/shared/channels.js';
import Logger from 'electron-log/main.js';
import { randomUUID } from 'node:crypto';

function buildReply(
    type: ChannelType,
    envelope: ChannelIncomingEnvelope,
    text: string,
): ChannelOutgoingEnvelope {
    return {
        id: randomUUID(),
        channelType: type,
        userId: envelope.userId,
        text,
        replyToMessageId: envelope.id,
    };
}

async function replyError(
    type: ChannelType,
    envelope: ChannelIncomingEnvelope,
    text: string,
): Promise<void> {
    const channel = appLife.channels.getChannel(type);
    if (!channel) {
        Logger.warn(
            `[channels/messages] 无法回复错误：通道 ${type} 实例不存在`,
        );
        return;
    }

    try {
        await channel.send(buildReply(type, envelope, text));
    } catch (e) {
        Logger.error(
            `[channels/messages] 回复错误消息失败 (${type})：` +
            `${e instanceof Error ? e.message : String(e)}`,
        );
    }
}

/** 入站消息统一入口。 */
export async function dispatchMessage(
    type: ChannelType,
    envelope: ChannelIncomingEnvelope,
): Promise<void> {
    try {
        const cfg = configService().getChannel(type);
        const agentDir = cfg?.agentDir?.trim();
        if (!agentDir) {
            Logger.warn(
                `[channels/messages] 通道 ${type} 未绑定 agentDir，丢弃消息 ${envelope.id}`,
            );
            await replyError(
                type,
                envelope,
                '当前聊天工具尚未绑定项目目录，无法处理消息。',
            );
            return;
        }

        const files = envelope.files?.filter(
            (path) => path.trim().length > 0,
        );

        const content =
            envelope.text.trim().length > 0
                ? envelope.text
                : files && files.length > 0
                    ? '[附件]'
                    : '';

        if (!content) {
            Logger.warn(
                `[channels/messages] 通道 ${type} 收到空消息 ${envelope.id}，忽略`,
            );
            return;
        }

        let project;
        try {
            project = await projectManager.ensureProjectByPath(agentDir);
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels/messages] 打开项目失败 (${type}) path=${agentDir}：${message}`,
            );
            await replyError(
                type,
                envelope,
                '打开目标项目失败，消息未处理。',
            );
            return;
        }

        let payload;
        try {
            payload = sendMessagePayloadSchema.parse({
                content,
                ...(files && files.length > 0 ? { files } : {}),
            });
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels/messages] 构造 sendmessage payload 失败 (${type}) ` +
                `message=${envelope.id}：${message}`,
            );
            await replyError(
                type,
                envelope,
                '消息内容无效，无法处理。',
            );
            return;
        }

        try {
            const result = await crpc_call<unknown>(project, {
                methodName: 'sendmessage',
                payload,
            });

            if (
                !result ||
                typeof result !== 'object' ||
                typeof (result as { id?: unknown }).id !== 'string'
            ) {
                throw new Error('sendmessage 返回缺少 id');
            }
        } catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            Logger.error(
                `[channels/messages] sendmessage 失败 (${type}) ` +
                `project=${agentDir} message=${envelope.id}：${message}`,
            );
            await replyError(
                type,
                envelope,
                '消息投递失败，请稍后重试。',
            );
            return;
        }

        Logger.info(
            `[channels/messages] 已投递入站消息 (${type}) ` +
            `id=${envelope.id} user=${envelope.userId} project=${agentDir}`,
        );
    } catch (e) {
        Logger.error(
            `[channels/messages] 处理 ${type} 入站消息出错：` +
            `${e instanceof Error ? e.message : String(e)}`,
        );
        await replyError(
            type,
            envelope,
            '消息处理出现异常，请稍后重试。',
        );
    }
}
// packages/renderer/src/lib/evthandle/crpc/handlers/querysendstatus.ts
//
// `querysendstatus` 的 handler：
//   - 做 payload 的最小化运行时校验（renderer 侧不引入 zod 运行时）；
//   - 直接委托 messageStore.querySendStatus(sessionId, messageId)，把内部
//     结果原样映射到共享 SendMessageStatus 枚举。
//
// 之所以只做薄薄一层：
//   - 状态判定逻辑已集中在 messageStore（与 sendmessage 入队 / 执行路径同源）；
//   - 此处若复制一份判定规则（例如再判断一次 pendingQueue），极易走样；
//     委托给 store 是唯一不会漂移的做法。

import { messageStore } from "$lib/store/local/msg.svelte";
import type {
    QuerySendStatusPayload,
    QuerySendStatusResponse,
} from "@app/main/types";
import type { CrpcHandler } from "../protocol";

/**
 * 校验并规范化来自 main 侧的 payload。
 *
 * 契约：两个字段都必须是非空字符串；缺失或类型错误直接抛错，
 * 交由 handleCrpcClarify 统一编码回 main。
 */
function parseQuerySendStatusPayload(
    payload: unknown,
): QuerySendStatusPayload {
    if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload)
    ) {
        throw new Error("querysendstatus: payload 必须是对象");
    }

    const record = payload as Record<string, unknown>;
    const { sessionId, messageId } = record;

    if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new Error("querysendstatus: payload.sessionId 必须是非空字符串");
    }
    if (typeof messageId !== "string" || messageId.length === 0) {
        throw new Error("querysendstatus: payload.messageId 必须是非空字符串");
    }

    return { sessionId, messageId };
}

/**
 * 按 (sessionId, messageId) 查询 sendmessage 请求状态。
 *
 * 返回值语义与 SendMessageStatus 枚举严格一致：
 *   - "executed" ：对应 user 消息已创建；
 *   - "queued"   ：仍在目标会话 pendingQueue 中等待；
 *   - "not_found"：两边都查不到。
 */
export const querySendStatusHandler = (async (
    payload: unknown,
): Promise<QuerySendStatusResponse> => {
    const { sessionId, messageId } = parseQuerySendStatusPayload(payload);
    const status = messageStore.querySendStatus(sessionId, messageId);
    return { status };
}) as CrpcHandler;
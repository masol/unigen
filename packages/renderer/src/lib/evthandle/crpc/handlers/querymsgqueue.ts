// packages/renderer/src/lib/evthandle/crpc/handlers/querymsgqueue.ts
//
// `querymsgqueue` 的 handler：
//   - 做 payload 的最小化运行时校验（renderer 侧不引入 zod 运行时）；
//   - 委托 messageStore.queryMsgQueue(...) 完成响应组装。
//
// 之所以只做薄薄一层：
//   - 队列组装 / 状态判定逻辑集中在 messageStore（与 sendmessage 入队 /
//     执行路径同源）；
//   - 此处若复制一份判定规则（例如再判断一次 pendingQueue），极易走样；
//     委托给 store 是唯一不会漂移的做法。

import { messageStore } from "$lib/store/local/msg.svelte";
import type {
    QueryMsgQueuePayload,
    QueryMsgQueueResponse,
} from "@app/main/types";
import type { CrpcHandler } from "../protocol";

/**
 * 校验并规范化来自 main 侧的 payload。
 *
 * 契约：两个字段均可选；一旦出现必须是非空字符串（trim 后）。
 * 空字符串视为"未提供"——便于调用方以空字符串占位表达"用默认值"。
 * 非字符串 / 数组 / 其它类型直接抛错，由上层统一编码回 main。
 */
function parseQueryMsgQueuePayload(payload: unknown): QueryMsgQueuePayload {
    if (payload == null) return {};
    if (
        typeof payload !== "object" ||
        Array.isArray(payload)
    ) {
        throw new Error("querymsgqueue: payload 必须是对象");
    }

    const record = payload as Record<string, unknown>;
    const { sessionId, messageId } = record;

    const parsed: QueryMsgQueuePayload = {};

    if (sessionId !== undefined && sessionId !== null) {
        if (typeof sessionId !== "string") {
            throw new Error("querymsgqueue: payload.sessionId 必须是字符串");
        }
        const trimmed = sessionId.trim();
        if (trimmed.length > 0) parsed.sessionId = trimmed;
    }

    if (messageId !== undefined && messageId !== null) {
        if (typeof messageId !== "string") {
            throw new Error("querymsgqueue: payload.messageId 必须是字符串");
        }
        const trimmed = messageId.trim();
        if (trimmed.length > 0) parsed.messageId = trimmed;
    }

    return parsed;
}

/**
 * 查询指定会话（或当前 active 会话）的消息队列；
 * 若请求带 messageId，则额外回填该消息的状态。
 */
export const queryMsgQueueHandler = (async (
    payload: unknown,
): Promise<QueryMsgQueueResponse> => {
    const parsed = parseQueryMsgQueuePayload(payload);
    return messageStore.queryMsgQueue(parsed);
}) as CrpcHandler;
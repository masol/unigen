import type { IProjectContext } from "$libs/project/type.js";
import {
    NormalResponse,
    PingResponse,
    QuerySendStatusPayload,
    QuerySendStatusResponse,
    RpcCallOptions,
    SendMessagePayload,
    SendMessageResponse,
} from "$types/shared/api/crpc.js";
import {
    crpc_call,
} from "./crpc.js";


export const CRPC_METHOD_PING = "ping" as const;
export const CRPC_METHOD_OPENPROJECT = "openproject" as const;
export const CRPC_METHOD_SENDMESSAGE = "sendmessage" as const;
export const CRPC_METHOD_QUERYSENDSTATUS = "querysendstatus" as const;

/**
 * 按方法名发起一次通用 RPC 调用（快捷入口）。
 *
 * 相较于直接构造 `RpcRequest`，这里省略了 payload 为 undefined 时的空字段处理，
 * 更适合在调用点按名字快速发起请求。
 */
export function crpc_callNamed<T = unknown>(
    prj: IProjectContext,
    methodName: string,
    payload?: unknown,
    options: RpcCallOptions = {},
): Promise<T> {
    return crpc_call<T>(
        prj,
        payload === undefined ? { methodName } : { methodName, payload },
        options,
    );
}

/**
 * `ping` 快捷调用。
 *
 * 用于探活 / 就绪检查，返回 `{ pong, ready }`。
 */
export function crpc_ping(
    prj: IProjectContext,
    timeout: number = 1000
): Promise<PingResponse> {
    return crpc_callNamed<PingResponse>(
        prj,
        CRPC_METHOD_PING,
        undefined,
        {
            timeoutMs: timeout
        },
    );
}

export function crpc_openproject(
    prj: IProjectContext,
    path: string,
    timeout?: number
): Promise<NormalResponse> {
    return crpc_callNamed<NormalResponse>(
        prj,
        CRPC_METHOD_OPENPROJECT,
        {
            path
        },
        {
            timeoutMs: timeout
        },
    );
}

/**
 * `sendmessage` 快捷调用。
 *
 * 由 main 侧发起，请求 renderer 向指定/当前会话追加一条 user 消息。
 * 返回新建（或预分配）user 消息 id、所属 sessionId、以及初始 queuePosition。
 */
export function crpc_sendmessage(
    prj: IProjectContext,
    payload: SendMessagePayload,
    timeout?: number
): Promise<SendMessageResponse> {
    return crpc_callNamed<SendMessageResponse>(
        prj,
        CRPC_METHOD_SENDMESSAGE,
        payload,
        {
            timeoutMs: timeout
        },
    );
}

/**
 * `querysendstatus` 快捷调用。
 *
 * 由 main 侧发起，按 (sessionId, messageId) 查询一条 sendmessage 请求的状态：
 *   - "executed" ：已创建 user 消息（已实际执行）；
 *   - "queued"   ：仍在目标会话的 pendingQueue 中等待；
 *   - "not_found"：两边都查不到。
 *
 * 建议搭配 sendmessage 返回的 (id, sessionId) 使用：
 *   const r = await crpc_sendmessage(prj, {...});
 *   const { status } = await crpc_querysendstatus(prj, {
 *     sessionId: r.sessionId, messageId: r.id,
 *   });
 */
export function crpc_querysendstatus(
    prj: IProjectContext,
    payload: QuerySendStatusPayload,
    timeout?: number,
): Promise<QuerySendStatusResponse> {
    return crpc_callNamed<QuerySendStatusResponse>(
        prj,
        CRPC_METHOD_QUERYSENDSTATUS,
        payload,
        {
            timeoutMs: timeout,
        },
    );
}
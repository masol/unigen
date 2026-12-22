import type { IProjectContext } from "$libs/project/type.js";
import { type RpcCallOptions, type RpcRequest, rpcRequestSchema } from "$types/shared/api/crpc.js";
import Logger from "electron-log/main.js";
import { UI_clarify } from "./clarify.js";

/**
 * 通过 clarify 通道发起 RPC 时使用的 mode。
 * renderer 侧按同一常量识别并解码 options[0]。
 */
export const RPC_CLARIFY_MODE = "rpc" as const;


function serializeRpcRequest(request: RpcRequest): string {
    const encoded = JSON.stringify({
        methodName: request.methodName,
        ...(request.payload !== undefined ? { payload: request.payload } : {}),
    });
    if (encoded === undefined) {
        throw new Error("RPC 请求无法序列化为 JSON");
    }
    return encoded;
}

/** 将 RPC 请求编码为 clarify options[0] 的字符串协议。 */
export function encodeRpcClarifyPayload(request: RpcRequest): string {
    return serializeRpcRequest(rpcRequestSchema.parse(request));
}

/** 解码 clarify options[0] 中的 RPC 请求；renderer 侧可复用。 */
export function decodeRpcClarifyPayload(encoded: string): RpcRequest {
    const parsed: unknown = JSON.parse(encoded);
    return rpcRequestSchema.parse(parsed);
}

/**
 * 通过 clarify 通道发起一次通用 RPC 调用。
 *
 * 协议：
 * - clarify.mode = RPC_CLARIFY_MODE
 * - clarify.options[0] = encodeRpcClarifyPayload({ methodName, payload })
 * - clarify 返回的 user_response 必须是 JSON 文本；解析后的任意 JSON 值作为结果返回。
 *
 * 注意：clarify 的契约是“总是 resolve”，超时/取消/UI 未回答时会得到默认中文回答；
 * 该回答不是合法 JSON，因此本函数会 reject。调用方可用 signal/timeoutMs 控制等待。
 *
 * payload 与返回值都必须能由 JSON 表示；payload 中 BigInt、循环引用等会在编码阶段抛错。
 */
export async function crpc_call<T = unknown>(
    prj: IProjectContext,
    request: RpcRequest,
    options: RpcCallOptions = {},
): Promise<T> {
    const parsed = rpcRequestSchema.parse(request);
    const encoded = serializeRpcRequest(parsed);
    const question = options.question ?? `RPC 调用：${parsed.methodName}`;

    const { user_response } = await UI_clarify.clarify(prj, {
        question,
        mode: RPC_CLARIFY_MODE,
        options: [encoded],
        ...(options.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.sid ? { sid: options.sid } : {}),
    });

    try {
        return JSON.parse(user_response) as T;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        Logger.error(
            `[RPC] 方法 ${parsed.methodName} 返回不是合法 JSON: ${message}`,
        );
        throw new Error(
            `RPC 方法 ${parsed.methodName} 返回不是合法 JSON（可能是用户未回答、超时/取消或协议错误）: ${message}`,
            {
                cause: error
            }
        );
    }
}
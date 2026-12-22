import { safeApi } from "$lib/utils/api";
import Logger from "electron-log/renderer.js";
import { crpcHandlers } from "./handlers";
import {
    CrpcRequestError,
    decodeCrpcRequest,
    encodeCrpcError,
    encodeCrpcResult,
} from "./protocol";

export type CrpcClarifyEvent = {
    question: string;
    uuid: string;
    options?: string[];
};

/**
 * 处理 clarify 通道上的 rpc 模式。
 * 由 clarify.ts 的单一 listener 分发调用，不自行注册 evtbus。
 */
export async function handleCrpcClarify(
    evt: CrpcClarifyEvent,
): Promise<void> {
    let answer: string;

    try {
        const encodedRequest = evt.options?.[0];
        if (!encodedRequest) {
            throw new CrpcRequestError(
                "MISSING_REQUEST",
                "RPC 请求缺少 options[0] 编码载荷",
            );
        }

        const request = decodeCrpcRequest(encodedRequest);
        const handler = crpcHandlers[request.methodName];

        if (!handler) {
            throw new CrpcRequestError(
                "METHOD_NOT_FOUND",
                `未知 RPC 方法：${request.methodName}`,
            );
        }

        const result = await handler(request.payload);
        answer = encodeCrpcResult(result);
    } catch (error) {
        const code =
            error instanceof CrpcRequestError
                ? error.code
                : "HANDLER_ERROR";
        const message = error instanceof Error ? error.message : String(error);

        Logger.error(`[CRPC] 处理失败 (${code}): ${message}`);
        answer = encodeCrpcError(code, message);
    }

    try {
        await safeApi().project.clarify({
            uuid: evt.uuid,
            answer,
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        Logger.error(`[CRPC] 回传结果失败: ${message}`);
    }
}
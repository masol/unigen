import type { RpcRequest } from "@app/main/types";

export type CrpcHandler<INPUT = unknown, OUTPUT = unknown> = (payload: INPUT) => OUTPUT | Promise<OUTPUT>;

export class CrpcRequestError extends Error {
    constructor(
        public readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = "CrpcRequestError";
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value)
    );
}

/** 解码 clarify.options[0] 中的 RPC 请求。 */
export function decodeCrpcRequest(encoded: string): RpcRequest {
    let parsed: unknown;

    try {
        parsed = JSON.parse(encoded);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new CrpcRequestError(
            "INVALID_JSON",
            `RPC 请求不是合法 JSON：${message}`,
        );
    }

    if (
        !isRecord(parsed) ||
        typeof parsed.methodName !== "string" ||
        parsed.methodName.length === 0
    ) {
        throw new CrpcRequestError(
            "INVALID_REQUEST",
            "RPC 请求缺少非空 methodName",
        );
    }

    if (parsed.payload !== undefined) {
        return {
            methodName: parsed.methodName,
            payload: parsed.payload,
        };
    }

    return {
        methodName: parsed.methodName,
    };
}

/** 将 RPC 返回值编码为 clarify.answer 的 JSON 文本。 */
export function encodeCrpcResult(value: unknown): string {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
        throw new CrpcRequestError(
            "UNSERIALIZABLE_RESULT",
            "RPC 结果无法序列化为 JSON",
        );
    }
    return encoded;
}

/**
 * 将错误编码为 JSON 信封。
 *
 * 当前 main 侧 crpc_call 会把解析后的任意 JSON 作为结果返回，
 * 因此错误会以 `{ error: { code, message } }` 形式回到调用方。
 */
export function encodeCrpcError(code: string, message: string): string {
    return JSON.stringify({
        error: {
            code,
            message,
        },
    });
}
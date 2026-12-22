import z from "zod";

export const rpcRequestSchema = z.object({
    methodName: z.string().min(1).describe("RPC 方法名"),
    payload: z.unknown().optional().describe("任意 JSON 可序列化 payload"),
});

export type RpcRequest = z.infer<typeof rpcRequestSchema>;

export type RpcCallOptions = {
    /** 展示给用户的追问文案；省略时使用 `RPC 调用：<methodName>`。 */
    question?: string;
    /** 等待用户回答的超时毫秒数；省略使用 clarify 默认值。 */
    timeoutMs?: number;
    /** 外部取消信号；abort 后 clarify 返回默认回答，本函数会因非 JSON 而 reject。 */
    signal?: AbortSignal;
    /** 指示发送消息的 Agent 所属 SID。 */
    sid?: string;
};

export type PingResponse = {
    pong: boolean;
    ready: boolean;
}

export type NormalResponse = {
    success: boolean;
    error?: string;
}

/**
 * `sendmessage` 请求 payload。
 *
 * 由 main 侧发起，请求 renderer 向当前会话追加一条 user 消息。
 */
export const sendMessagePayloadSchema = z.object({
    content: z.string().min(1).describe("要发送的消息内容；命令消息需保留前导 '/'"),
    files: z.array(z.string()).optional().describe("随消息发送的文件路径列表"),
});

export type SendMessagePayload = z.infer<typeof sendMessagePayloadSchema>;

/**
 * `sendmessage` 响应。
 *
 * 返回新建 user 消息的 id，便于调用方关联/定位该消息。
 */
export type SendMessageResponse = {
    id: string;
};
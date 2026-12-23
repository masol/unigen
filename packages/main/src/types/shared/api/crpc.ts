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
 * 由 main 侧发起，请求 renderer 向指定/当前会话追加一条 user 消息。
 */
export const sendMessagePayloadSchema = z.object({
    content: z.string().min(1).describe("要发送的消息内容；命令消息需保留前导 '/'"),
    files: z.array(z.string()).optional().describe("随消息发送的文件路径列表"),
    session: z
        .string()
        .optional()
        .describe(
            "目标会话 ID。省略或为空时使用当前 active 会话；字面量 \"new\" 表示新建会话后执行。",
        ),
});

export type SendMessagePayload = z.infer<typeof sendMessagePayloadSchema>;

/**
 * `sendmessage` 响应。
 *
 * - id：新建 user 消息的 id。**无论立即执行还是入队，都会提前分配**，
 *   后续实际创建 message 时复用；调用方可据此在返回后按 id 查询状态。
 * - sessionId：该消息所属会话（用于 `querysendstatus` 等后续查询）。
 * - queuePosition：该请求前方尚未执行的任务数。
 *   立即执行时为 0；入队时等于目标会话队列中排在它之前的请求数。
 */
export type SendMessageResponse = {
    id: string;
    sessionId: string;
    queuePosition: number;
};

/**
 * `sendmessage` 任务状态枚举。
 *
 * 属于"跨进程共享语义"，刻意放在这里而不是 renderer 私有模块里：
 *   - main 侧需要通过 `querysendstatus` 拿到并做判断；
 *   - renderer 侧 `messageStore.querySendStatus` 返回同类型，加一个
 *     re-export 即可避免两边漂移。
 *
 * 语义：
 *   - "executed" ：对应的 user 消息已创建；
 *   - "queued"   ：仍在该会话 pendingQueue 中等待；
 *   - "not_found"：两边都查不到（已删除 / 跨应用重启 / id 有误）。
 */
export type SendMessageStatus = "executed" | "queued" | "not_found";

/**
 * `querysendstatus` 请求 payload。
 *
 * 对应用户在 `sendmessage` 返回后，按 (sessionId, messageId) 轮询该任务的
 * 状态；payload 两个字段都必须非空。
 */
export const querySendStatusPayloadSchema = z.object({
    sessionId: z.string().min(1).describe("目标会话 id"),
    messageId: z.string().min(1).describe("目标 user 消息 id"),
});

export type QuerySendStatusPayload = z.infer<typeof querySendStatusPayloadSchema>;

/**
 * `querysendstatus` 响应。
 *
 * 只返回状态本身（不重复 id / sessionId），由调用方自行持有入参即可对照。
 * 若希望响应自带 echo（便于并发轮询时对齐），可扩展字段，但当前实现保持最小。
 */
export type QuerySendStatusResponse = {
    status: SendMessageStatus;
};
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
    tools: z
        .array(z.string())
        .optional()
        .describe(
            "附加的工具 id 列表；省略或空数组表示不附加。",
        ),
});

export type SendMessagePayload = z.infer<typeof sendMessagePayloadSchema>;

/**
 * `sendmessage` 响应。
 *
 * - id：新建 user 消息的 id。**无论立即执行还是入队，都会提前分配**，
 *   后续实际创建 message 时复用；调用方可据此在返回后按 id 查询状态。
 * - sessionId：该消息所属会话（用于 `querymsgqueue` 等后续查询）。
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
 *   - main 侧需要通过 `querymsgqueue` 拿到并做判断；
 *   - renderer 侧 `messageStore.queryMsgQueue` 返回同类型，加一个
 *     re-export 即可避免两边漂移。
 *
 * 语义：
 *   - "executed" ：对应的 user 消息已创建；
 *   - "queued"   ：仍在该会话 pendingQueue 中等待；
 *   - "not_found"：两边都查不到（已删除 / 跨应用重启 / id 有误）。
 */
export type SendMessageStatus = "executed" | "queued" | "not_found";

/**
 * `querymsgqueue` 请求 payload。
 *
 * 语义：
 *   - sessionId 省略/空 → 使用当前 active 会话；
 *   - messageId 省略 → 只返回该会话的队列；
 *   - messageId 提供 → 额外回填该消息的状态（见 `messageStatus`）。
 */
export const queryMsgQueuePayloadSchema = z.object({
    sessionId: z
        .string()
        .optional()
        .describe("目标会话 id；省略或空字符串表示当前 active 会话"),
    messageId: z
        .string()
        .optional()
        .describe("可选。传入则额外返回该消息的状态"),
});

export type QueryMsgQueuePayload = z.infer<typeof queryMsgQueuePayloadSchema>;

/**
 * 队列中的一条消息（按执行顺序排列）。
 *
 * 这是 `PendingSend` 的对外投影：不暴露 tools / skills 快照等内部调度
 * 细节（调用方关心的是"谁在排队 / 内容是什么"，而不是怎么送）。
 */
export type QueryMsgQueueItem = {
    /** 预分配的消息 id（sendmessage 时即返回） */
    messageId: string;
    /** 用户消息内容（完整，命令消息保留前导 '/'） */
    content: string;
    /** 随消息发送的文件路径列表 */
    files: string[];
    /** 命令消息标记；null 表示普通消息 */
    mode: "cmd" | null;
    /** 在队列中的位置（0-based，0 为最先执行） */
    position: number;
};

/** 若请求携带 messageId，回填该消息在目标会话下的状态。 */
export type QueryMsgQueueMessageStatus = {
    messageId: string;
    status: SendMessageStatus;
};

/**
 * `querymsgqueue` 响应。
 *
 * - sessionId：实际解析到的会话 id —— 请求省略 sessionId 时即当前 active 会话；
 * - queue：该会话下排队中的消息（按执行顺序）；已执行的不在队列中；
 * - queueLength：等价于 queue.length，便于直接读取；
 * - messageStatus：仅当请求携带 messageId 时才出现。
 */
export type QueryMsgQueueResponse = {
    sessionId: string;
    queue: QueryMsgQueueItem[];
    queueLength: number;
    messageStatus?: QueryMsgQueueMessageStatus;
};
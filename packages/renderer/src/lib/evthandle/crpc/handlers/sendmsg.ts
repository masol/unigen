import { dispatchSendMessage } from "$lib/store/local/msg/dispatch";
import type {
    SendMessagePayload,
    SendMessageResponse,
} from "@app/main/types";
import type { CrpcHandler } from "../protocol";

/**
 * 运行时校验：确保 payload 结构合理后再进入 dispatch 层。
 *
 * 之所以在此手动校验而非依赖 zod schema：
 *   - renderer 侧不引入 zod 依赖，且 schema 主要用于主侧类型推导；
 *   - 需要手动做最小化校验，避免把 `unknown` 直接断言成业务类型。
 */
function parseSendMessagePayload(payload: unknown): SendMessagePayload {
    if (
        typeof payload !== "object" ||
        payload === null ||
        Array.isArray(payload)
    ) {
        throw new Error("sendmessage: payload 必须是对象");
    }

    const record = payload as Record<string, unknown>;
    const { content, files, session, tools } = record;

    if (typeof content !== "string" || content.trim().length === 0) {
        throw new Error("sendmessage: payload.content 必须是非空字符串");
    }

    if (files !== undefined) {
        if (
            !Array.isArray(files) ||
            files.some((file) => typeof file !== "string")
        ) {
            throw new Error("sendmessage: payload.files 必须是字符串数组");
        }
    }

    if (session !== undefined && typeof session !== "string") {
        throw new Error("sendmessage: payload.session 必须是字符串");
    }

    if (tools !== undefined) {
        if (
            !Array.isArray(tools) ||
            tools.some((tool) => typeof tool !== "string")
        ) {
            throw new Error("sendmessage: payload.tools 必须是字符串数组");
        }
    }

    const normalized: SendMessagePayload = { content };
    if (files !== undefined) normalized.files = files as string[];
    if (session !== undefined) normalized.session = session;
    if (tools !== undefined) normalized.tools = tools as string[];

    return normalized;
}

/**
 * 服务器（main 侧）通过 CRPC 反调 renderer 的 `sendmessage` handler。
 *
 * payload: { content: string; files?: string[]; session?: string; tools?: string[] }
 *   - session 省略/为空 → 使用当前 active 会话；
 *   - session === "new" → 新建会话并执行；
 *   - session === <sid> → 按指定会话执行；
 *   - tools 省略/空数组 → 仅使用 selectedTools 快照；
 *   - tools 提供 → 与 selectedTools 合并（去重、保序、不覆盖）后一起发出。
 *
 * response: { id: string; sessionId: string; queuePosition: number }
 *
 * 关键变化（相对旧实现）：
 *   - 引入了 queued 语义：目标 session 正在任务中时不再拒绝，而是入队并返回
 *     queuePosition；已执行则为 0；
 *   - 预分配 id：无论入队还是立即执行，messageId 在握手时即确定并返回给调用方，
 *     实际创建 message 时复用；调用方可在返回后按 id 查询状态。
 */
export const sendMessageHandler = (async (
    payload: unknown,
): Promise<SendMessageResponse> => {
    const parsed = parseSendMessagePayload(payload);
    return await dispatchSendMessage(parsed);
}) as CrpcHandler;
import { messageStore } from "$lib/store/local/msg.svelte";
import { detectCommand } from "$lib/utils/str";
import type { SendMessagePayload, SendMessageResponse } from "@app/main/types";
import Logger from "electron-log/renderer.js";
import type { CrpcHandler } from "../protocol";


/**
 * 校验并规范化来自 main 侧的 RPC payload。
 *
 * 这里手动做运行时校验，避免把 `unknown` 直接断言成业务类型。
 */
function parseSendMessagePayload(payload: unknown): SendMessagePayload {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new Error("sendmessage: payload 必须是对象");
    }

    const record = payload as Record<string, unknown>;
    const { content, files } = record;

    if (typeof content !== "string" || content.trim().length === 0) {
        throw new Error("sendmessage: payload.content 必须是非空字符串");
    }

    if (files === undefined) {
        return { content };
    }

    if (!Array.isArray(files) || files.some((file) => typeof file !== "string")) {
        throw new Error("sendmessage: payload.files 必须是字符串数组");
    }

    return { content, files: files as string[] };
}

/**
 * 发送入口。
 *
 * 关键决策：
 * - 命令消息保留**原始输入**（含前导 "/"），由主进程按命令语法解析；
 *   普通消息沿用 trim 后的内容，与既有行为一致；
 * - 命令消息的 `mode` 设为 "cmd"，由持久化层 / 渲染层据此区分样式，
 *   并随 runCommand 一并下发给主进程；
 * - 服务器的最终裁决（是否为命令）通过 `runcommand-noty` 事件回传，
 *   由 messageStore 侧反写 user 消息的 `mode`（见 msg.svelte.ts）。
 *
 * 返回值：成功时返回新建 user 消息的 id；当前状态不允许发送时返回 null。
 */
async function handleSend(content: string, files: string[] = []): Promise<string | null> {
    if (
        !content.trim() ||
        messageStore.isLoading ||
        messageStore.isReloading ||
        messageStore.isDeleting
    )
        return null;

    const { isCommand, body } = detectCommand(content);
    const sendMode: "cmd" | null = isCommand ? "cmd" : null;

    const userMsg = messageStore.addMessage({
        role: "user",
        content: body,
        files,
        // 命令消息：在创建时即携带 mode，方便渲染层立即以命令样式展示；
        // 若服务器裁决为非命令，runcommand-noty 会把它改回 null。
        mode: sendMode,
    });

    messageStore.AIResponse(userMsg, sendMode).catch(Logger.error);

    return userMsg.id;
}

/**
 * 服务器（main 侧）通过 CRPC 反调 renderer 的 `sendmessage` handler。
 *
 * payload: { content: string; files?: string[] }
 * response: { id: string } —— 新建 user 消息的 id
 */
export const sendMessageHandler = (async (payload: unknown): Promise<SendMessageResponse> => {
    const { content, files } = parseSendMessagePayload(payload);
    const id = await handleSend(content, files);

    if (id === null) {
        throw new Error("sendmessage: 当前状态不允许发送消息");
    }

    return { id };
}) as CrpcHandler;
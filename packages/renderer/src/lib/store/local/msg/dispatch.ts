// packages/renderer/src/lib/store/local/msg/dispatch.ts
//
// crpc_sendmessage 的"负载"层：
//   - 解析 session 参数（未指定 → active / 字面量 "new" → 新建 / 其他 → 指定）；
//   - 提前分配 messageId（满足"未执行也可返回 id" 的契约）；
//   - 固化 tools：selectedTools 快照 + payload.tools（附加、去重）；
//   - 根据目标 session 是否正在任务中，决定入队或立即执行。
//
// 该模块不持有状态，只做参数解析与委托；具体的入队 / 执行由 messageStore
// 负责（enqueuePending / executePendingNow）。
//
// 之所以单独成文件：
//   - 避免把"session 解析 + 队列判断"这种业务编排逻辑塞进 handler 或 store；
//   - handler 只需做最小化的运行时校验即可透传。

import { sessionStore } from "$lib/store/local/session.store.svelte";
import { detectCommand } from "$lib/utils/str";
import type {
    SendMessagePayload,
    SendMessageResponse,
} from "@app/main/types";
import Logger from "electron-log/renderer.js";
import { messageStore } from "../msg.svelte";
import { newId } from "./helpers";
import type { PendingSend } from "./sendqueue";

/**
 * 合并 tools 列表：
 *   - 先选 selectedTools 快照，再依次叠加 payload.tools；
 *   - 重复 id 保留首次出现（selectedTools 侧优先）；
 *   - 空/未提供 payload.tools 时等价于只取 selectedTools。
 *
 * 语义要点：payload.tools 是「附加」而非「覆盖」，且无开关 —— 合并是静默行为。
 */
function mergeToolIds(
    selected: readonly string[],
    extra: readonly string[] | undefined,
): string[] {
    if (!extra || extra.length === 0) return [...selected];
    const seen = new Set<string>(selected);
    const merged = [...selected];
    for (const id of extra) {
        if (seen.has(id)) continue;
        seen.add(id);
        merged.push(id);
    }
    return merged;
}

/**
 * 构造一次发送的 PendingSend 快照。
 *
 * tools = selectedTools 快照 ⊕ payload.tools（附加、去重保序）。
 * skills 仅取 selectedSkills 快照（当前协议不支持从 payload 覆盖）。
 *
 * 二者都在此固化：即使入队（排队等待）期间用户在输入栏改动选择，
 * 也不影响本任务（与 AutoCompletionRuntime 的快照哲学一致）。
 */
function buildPendingSend(
    sessionId: string,
    messageId: string,
    payload: SendMessagePayload,
): PendingSend {
    const { isCommand } = detectCommand(payload.content);
    return {
        sessionId,
        messageId,
        content: payload.content,
        files: payload.files ?? [],
        mode: isCommand ? "cmd" : null,
        tools: mergeToolIds(
            messageStore.selectedTools.map((t) => t.id),
            payload.tools,
        ),
        skills: messageStore.selectedSkills.map((s) => s.id),
    };
}

/**
 * 解析目标 session id。
 *
 * 契约：
 *   - payload.session 为空/未指定 → 使用当前 active 会话；
 *   - payload.session === "new"    → 新建会话并返回其 id；
 *   - 其他非字符串/非空字符串      → 直接作为目标会话 id。
 *
 */
async function resolveTargetSession(
    requested: string | undefined,
): Promise<string> {
    const raw = requested?.trim();
    if (!raw) {
        const active = sessionStore.activeSessionId;
        if (!active) {
            throw new Error(
                "sendmessage: 没有可用的当前会话，请先打开或新建一个会话后再发送",
            );
        }
        return active;
    }
    if (raw === "new") {
        const created = await sessionStore.createSession();
        if (!created) {
            throw new Error("sendmessage: 新建会话失败（未返回有效会话 id）");
        }
        return created;
    }
    return raw;
}

/**
 * 主入口：来自 main 侧的 sendmessage RPC 经此函数落到 messageStore。
 *
 * 语义：
 *   - 目标 session 正在任务中 → 入队；queuePosition 为该 session 队列中排在
 *     当前任务之前的已有任务数；提前分配的 messageId 随 pending 一起等待，
 *     后续实际执行时复用；
 *   - 否则立即执行；queuePosition=0。
 *
 * 任何异常以 Error 抛出，由 handleCrpcClarify 统一编码回 main 侧。
 */
export async function dispatchSendMessage(
    payload: SendMessagePayload,
): Promise<SendMessageResponse> {
    const content = payload.content;
    if (typeof content !== "string" || content.trim().length === 0) {
        throw new Error("sendmessage: content 必须是非空字符串");
    }

    if (messageStore.isReloading) {
        throw new Error("sendmessage: 正在同步会话，请稍后重试");
    }
    if (messageStore.isDeleting) {
        throw new Error("sendmessage: 正在删除消息，请稍后重试");
    }

    const sid = await resolveTargetSession(payload.session);
    const id = newId();

    const pending = buildPendingSend(sid, id, payload);

    if (messageStore.isSessionRunning(sid)) {
        const queuePosition = messageStore.enqueuePending(pending);
        Logger.debug("[dispatch] sendmessage enqueued", {
            sid,
            id,
            queuePosition,
        });
        return { id, sessionId: sid, queuePosition };
    }

    return await messageStore.executePendingNow(pending);
}
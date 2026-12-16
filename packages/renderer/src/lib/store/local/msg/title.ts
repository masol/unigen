// packages/renderer/src/lib/store/local/msg/title.ts

import { safeApi } from "$lib/utils/api";
import { truncate } from "$lib/utils/str";
import type { TitleMethod } from "@app/main/types";
import Logger from "electron-log/renderer";
import { configStore } from "../../config.svelte";
import type { ChatMessage } from "../chat.types";

const KEYWORD_TITLE_METHOD = "keyword" as TitleMethod;
const KEYWORD_SOURCE_MIN_LENGTH = 150;
const SHORT_SOURCE_TITLE_LENGTH = 60;
const HISTORY_INDEX_CUTOFF = 10;
const HISTORY_TAIL_MIN_LENGTH = 50;

function fallbackTitle(content: string): string {
    return truncate(content);
}

/**
 * 按“当前消息 -> 更早消息”的顺序收集用户发言。
 *
 * 当前消息的 i=0，前一条 i=1，前两条 i=2，依此类推。
 * 如果当前消息尚未写入 messages，也会显式放到 i=0 的位置。
 */
function collectUserContents(
    messages: readonly ChatMessage[],
    currentMessage: Pick<ChatMessage, "id" | "content">,
): string[] {
    const userMessages = messages.filter((m) => m.role === "user");
    const currentIndex = userMessages.findIndex(
        (m) => m.id === currentMessage.id,
    );

    if (currentIndex >= 0) {
        // 只取当前消息及其之前的历史，避免异常情况下把“未来消息”拼进来。
        return userMessages
            .slice(0, currentIndex + 1)
            .reverse()
            .map((m) => m.content);
    }

    // 某些调用方可能尚未把当前消息写入 messages，仍需把当前消息作为 i=0。
    return [
        currentMessage.content,
        ...userMessages.slice().reverse().map((m) => m.content),
    ];
}

function tailLengthForHistoryIndex(index: number): number {
    if (index >= HISTORY_INDEX_CUTOFF) {
        return HISTORY_TAIL_MIN_LENGTH;
    }
    return (HISTORY_INDEX_CUTOFF - index) * 100;
}

function buildKeywordSource(
    messages: readonly ChatMessage[],
    currentMessage: Pick<ChatMessage, "id" | "content">,
): string {
    const contents = collectUserContents(messages, currentMessage);

    return contents
        .map((content, index) => {
            const tailLength = tailLengthForHistoryIndex(index);
            return content.slice(-tailLength);
        })
        .join("\n");
}

async function buildKeywordTitle(
    messages: readonly ChatMessage[],
    currentMessage: Pick<ChatMessage, "id" | "content">,
): Promise<string> {
    const source = buildKeywordSource(messages, currentMessage);

    if (source.length < KEYWORD_SOURCE_MIN_LENGTH) {
        return source.slice(0, SHORT_SOURCE_TITLE_LENGTH);
    }

    const title = await safeApi().nlp.getTitle({ text: source });
    if (typeof title === "string") {
        const normalized = title.trim();
        if (normalized) {
            return normalized;
        }
    }

    return fallbackTitle(currentMessage.content);
}

/**
 * 根据配置生成会话标题。
 *
 * - titleMethod === "keyword"：使用会话历史用户发言拼接后调用 NLP 关键词提取；
 * - 其他值（包括显式 "truncate"）：保持原有截断策略。
 *
 * 任何异常都会退化为截断策略，保证标题生成不影响主流程。
 */
export async function buildSessionTitle(
    messages: readonly ChatMessage[],
    currentMessage: Pick<ChatMessage, "id" | "content">,
): Promise<string> {
    try {
        if (configStore.titleMethod !== KEYWORD_TITLE_METHOD) {
            return fallbackTitle(currentMessage.content);
        }

        return await buildKeywordTitle(messages, currentMessage);
    } catch (err) {
        Logger.error("[MessageStore] buildSessionTitle failed", err);
        return fallbackTitle(currentMessage.content);
    }
}
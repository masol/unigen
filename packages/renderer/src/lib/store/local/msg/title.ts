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

// CJK 统一表意文字（扩展 A / 基本区 / 兼容区）
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
// 从尾部反向扫描自然语言区段时，允许夹带的“非空、无 CJK”行数；
// 超过后视为离开自然语言区段（例如 repomix 的正文/代码区）。
const TRAILING_CJK_MAX_GAP_LINES = 3;
// 整个尾部窗口至少需要的 CJK 字符数，低于此值认为不是有意义的自然语言区段，
// 回退到原始尾部截取（保证纯英文场景行为不变）。
const TRAILING_CJK_MIN_CHARS = 10;

function countCjkChars(text: string): number {
    const matches = text.match(CJK_CHAR_RE);
    return matches ? matches.length : 0;
}

/**
 * 从尾部窗口中提取“以 CJK 自然语言为主的尾部区段”。
 *
 * 背景：用户经常把大段打包文本（repomix / 代码 / 结构化数据，通常为英文）
 * 与自然语言需求一起粘贴，且自然语言位于末尾。当前仅用 `slice(-N)` 会把
 * 末尾的英文噪音与自然语言一起交给 YAKE，导致提取的关键词偏英文。
 *
 * 策略：
 * 1. 从尾部按行反向扫描，记录包含 CJK 的行；
 * 2. 允许中间夹带至多 `TRAILING_CJK_MAX_GAP_LINES` 个“非空、无 CJK”行
 *    （中文描述里夹带的英文标识符/短代码片段）；
 * 3. 一旦连续超过该阈值，判定已离开自然语言区段，停止扫描；
 * 4. 若最终区段内的 CJK 字符不足 `TRAILING_CJK_MIN_CHARS`，返回 null，
 *    调用方回退到原始尾部截取（不回归纯英文场景）。
 */
function extractTrailingCjkRegion(text: string): string | null {
    if (countCjkChars(text) < TRAILING_CJK_MIN_CHARS) {
        return null;
    }

    const lines = text.split("\n");
    let startIndex = -1;
    let gap = 0;
    let cjkCharsInRegion = 0;

    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        const lineCjk = countCjkChars(line);

        if (lineCjk > 0) {
            startIndex = i;
            gap = 0;
            cjkCharsInRegion += lineCjk;
            continue;
        }

        // 空行不算“内容间隔”，允许自然语言段落之间有很多空行。
        if (line.trim().length === 0) {
            continue;
        }

        gap += 1;
        if (gap > TRAILING_CJK_MAX_GAP_LINES) {
            break;
        }
    }

    if (startIndex < 0 || cjkCharsInRegion < TRAILING_CJK_MIN_CHARS) {
        return null;
    }

    return lines.slice(startIndex).join("\n");
}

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
            // 先按窗口从尾部截取（保持原方向），再从窗口内分离出
            // CJK 自然语言区段；若窗口内 CJK 含量不足则回退到原始尾部截取。
            const tail = content.slice(-tailLength);
            return extractTrailingCjkRegion(tail) ?? tail;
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
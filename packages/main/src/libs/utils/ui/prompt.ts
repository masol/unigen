// packages/main/src/libs/utils/ui/prompt.ts
//
// 主进程侧命令式文本输入接口。
//
// 复用普通 clarify 通道：不传 mode，由默认 clarify UI 处理，用户自由
// 回答路径。异常时返回空串，由调用方决定如何重试。

import type { IProjectContext } from "$libs/project/type.js";
import Logger from "electron-log/main.js";
import { UI_clarify } from "./clarify.js";

/**
 * 请用户输入一段文本。
 *
 * 语义：
 * - 用户提交 → 返回输入内容（字符串）；
 * - 用户取消 / 关闭 / 异常 → 返回空字符串。
 *
 * 注意：这里刻意不传 `mode`，直接走 clarify 的默认交互；调用方应把
 * 空字符串视为“未提供有效输入”，而不是抛错。
 */
export async function user_prompt(
    prj: IProjectContext,
    question: string,
): Promise<string> {
    try {
        const { user_response } = await UI_clarify.clarify(prj, {
            question,
            options: [],
        });

        return typeof user_response === "string" ? user_response : "";
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        Logger.error(
            `[Prompt] 用户输入失败，按空输入处理: ${message}`,
        );
        return "";
    }
}
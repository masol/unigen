import type { IProjectContext } from "$libs/project/type.js";
import {
    USER_CONFIRM_ANSWER_YES,
    USER_CONFIRM_CLARIFY_MODE,
    encodeUserConfirmClarifyPayload,
    userConfirmRequestSchema,
    type UserConfirmRequest,
} from "$types/shared/tools/confirm.js";
import Logger from "electron-log/main.js";
import { UI_clarify } from "./clarify.js";

/**
 * 主进程侧命令式确认接口。
 *
 * 对外语义与 renderer 的 confirmStore.request 类似：
 * - 用户确认返回 true
 * - 用户取消、关闭、超时或异常兜底返回 false
 *
 * 实现上复用 clarify 通道的 mode="confirm"，将完整 confirm 参数序列化到
 * options[0] 中，renderer 按同一协议解码并调用 confirmStore.request。
 */
export async function user_confirm(
    prj: IProjectContext,
    request: UserConfirmRequest,
): Promise<boolean> {
    try {
        const parsed = userConfirmRequestSchema.parse(request);

        const { user_response } = await UI_clarify.clarify(prj, {
            question: parsed.message,
            mode: USER_CONFIRM_CLARIFY_MODE,
            options: [encodeUserConfirmClarifyPayload(parsed)],
        });

        return user_response === USER_CONFIRM_ANSWER_YES;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        Logger.error(`[Confirm] 用户确认失败或取消，按未确认处理: ${message}`);
        return false;
    }
}
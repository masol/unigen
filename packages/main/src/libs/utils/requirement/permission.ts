// packages/main/src/libs/utils/requirement/permission.ts

import {
    hasPermission,
    requirePermission,
    type PermissionLevel,
} from "$libs/tooldb/tools/permit-util.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";

/**
 * `hasPermission` 的保守版本：无命令上下文时会抛错，
 * 此处捕获并视为“无权限”，让调用方走拒绝分支而不是崩溃。
 */
export function safelyHasPermission(level: PermissionLevel): boolean {
    try {
        return hasPermission(level);
    } catch {
        return false;
    }
}

/**
 * 请求写配置权限：已有则直接通过；不足则请求**临时**授权。
 * 无命令上下文时 `requirePermission` 会抛错，安全起见返回 false。
 */
export async function ensureWritePermission(
    level: PermissionLevel,
    reason: string,
): Promise<boolean> {
    if (safelyHasPermission(level)) return true;
    try {
        return await requirePermission(level, reason, {
            title: "需要「配置权限」以自动补齐依赖",
        });
    } catch (e) {
        Logger.warn(`[requirement/ensure] 请求权限失败：${getErrorMessage(e)}`);
        return false;
    }
}
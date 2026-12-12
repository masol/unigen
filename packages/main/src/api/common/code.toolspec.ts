// packages/main/src/api/common/code.toolspec.ts
//
// Tool Spec 文件导入辅助：打开文件对话框、读取 JSON、zod 校验。
//
// 本文件只负责“把用户选择的 JSON 变成合法 ToolSpec”，
// 不负责安装、状态查询、返回运行时列表；这些仍由 code.ts 编排。

import { z } from "zod";

/**
 * 将 zod / 普通错误格式化成适合直接返回给 UI 的单行文本。
 */
export function formatToolspecError(error: unknown): string {
    if (error instanceof z.ZodError) {
        return error.issues
            .map((issue) => {
                const path =
                    issue.path.length > 0
                        ? issue.path.join(".")
                        : "<root>";
                return `${path}: ${issue.message}`;
            })
            .join("；");
    }
    return error instanceof Error ? error.message : String(error);
}
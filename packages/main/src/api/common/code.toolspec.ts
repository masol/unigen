// packages/main/src/api/common/code.toolspec.ts
//
// Tool Spec 文件导入辅助：打开文件对话框、读取 JSON、zod 校验。
//
// 本文件只负责“把用户选择的 JSON 变成合法 ToolSpec”，
// 不负责安装、状态查询、返回运行时列表；这些仍由 code.ts 编排。

import type { ToolSpec } from "$libs/toolspec/types.js";
import { toolSpecSchema } from "$libs/toolspec/types.schema.js";
import { WindowService } from "$libs/utils/window.js";
import { dialog } from "electron";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { RpcContext } from "../type.js";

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

export interface PickedToolspecFile {
    filePath: string;
    spec: ToolSpec;
}

/**
 * 打开文件对话框并读取一个 Tool Spec JSON。
 *
 * 返回值：
 *   - 用户取消：`null`
 *   - 读取 / JSON / schema 校验失败：抛错，错误信息已格式化
 *   - 成功：`{ filePath, spec }`
 */
export async function pickToolspecFile(
    context: RpcContext,
): Promise<PickedToolspecFile | null> {
    const result = await WindowService.instance.withModalWindow(
        context,
        (parent) =>
            dialog.showOpenDialog(parent, {
                title: "导入工具规范（Tool Spec JSON）",
                buttonLabel: "导入",
                properties: ["openFile", "dontAddToRecent"],
                filters: [
                    {
                        name: "Tool Spec JSON",
                        extensions: ["json"],
                    },
                ],
            }),
    );

    if (result.canceled || result.filePaths.length === 0) {
        return null;
    }

    const filePath = result.filePaths[0]!;
    let raw: string;
    try {
        raw = await readFile(filePath, "utf8");
    } catch (error) {
        throw new Error(
            `读取工具规范失败：${formatToolspecError(error)}`,
            {
                cause: error
            }
        );
    }

    let json: unknown;
    try {
        // 兼容 Windows 常见 UTF-8 BOM。
        json = JSON.parse(raw.replace(/^\uFEFF/u, ""));
    } catch (error) {
        throw new Error(
            `工具规范不是合法 JSON：${formatToolspecError(error)}`,
            {
                cause: error
            }
        );
    }

    try {
        const spec = toolSpecSchema.parse(json);
        return { filePath, spec };
    } catch (error) {
        throw new Error(
            `工具规范校验失败：${formatToolspecError(error)}`,
            {
                cause: error
            }
        );
    }
}
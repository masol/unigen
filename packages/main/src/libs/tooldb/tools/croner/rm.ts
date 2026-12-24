// packages/main/src/libs/tooldb/tools/croner/rm.ts
//
// 删除指定项目下的定时任务。
//
// - id 传 "all" 表示删除该项目下的全部条目；
// - 否则视为具体条目 ID；
// - 仅允许删除目标项目（默认当前项目）下的条目。

import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { requirePermission } from "../permit-util.js";
import { resolveCronerProjectPath } from "./project-path.js";

const inputSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe('要删除的条目 ID；或 "all" 表示删除该项目下的全部条目。'),
    project: z
        .string()
        .optional()
        .describe("可选。默认当前项目；跨项目时再传。"),
});

export type RmCronerInput = z.infer<typeof inputSchema>;

export interface RmCronerOutput {
    ok: boolean;
    id: string;
    message: string;
}

export const rmCronerTool: ToolDefinition<
    RmCronerInput,
    RmCronerOutput
> = {
    name: "rm_croner",
    description:
        '删除当前项目的定时任务。id 传具体 ID；或 "all" 删除该项目下全部。',
    inputSchema,
    execute: async ({ id, project }) => {
        const croner = appLife.croner;
        const projectPath = await resolveCronerProjectPath(project);

        if (id === "all") {
            const listed = croner.listByProject(projectPath);
            const allowed = await requirePermission(
                "config",
                `删除项目 ${projectPath} 下的全部定时任务（${listed.length} 个）`,
            );
            if (!allowed) {
                throw new Error(
                    "用户拒绝授予「配置权限」，已取消删除定时任务。",
                );
            }

            let removed = 0;
            for (const entry of listed) {
                if (await croner.remove(entry.id)) removed++;
            }

            return {
                ok: true,
                id: "all",
                message: `已删除 ${removed} 个定时任务`,
            };
        }

        const existing = croner.get(id);
        if (!existing) {
            return {
                ok: false,
                id,
                message: `未找到定时任务：${id}`,
            };
        }

        if (existing.agentDir !== projectPath) {
            throw new Error(
                `定时任务 ${id} 不属于项目 ${projectPath}，已拒绝删除。`,
            );
        }

        const displayName = existing.name?.trim();
        const allowed = await requirePermission(
            "config",
            `删除定时任务${displayName ? `「${displayName}」` : ` ${id}`}`,
        );
        if (!allowed) {
            throw new Error(
                "用户拒绝授予「配置权限」，已取消删除定时任务。",
            );
        }

        const removed = await croner.remove(id);
        if (!removed) {
            return {
                ok: false,
                id,
                message: `未找到定时任务：${id}`,
            };
        }

        return {
            ok: true,
            id,
            message: `已删除定时任务：${id}`,
        };
    },
};
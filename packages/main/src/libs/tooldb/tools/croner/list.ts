// packages/main/src/libs/tooldb/tools/croner/list.ts
//
// 列出指定项目下的定时任务。
//
// 默认只列启用中的（即当前有效的）；all=true 列出全部（含已停用）。
import { appLife } from "$libs/utils/tapable/applife.js";
import type { CronerEntry } from "$types/shared/api/croner.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { resolveCronerProjectPath } from "./project-path.js";

const inputSchema = z.object({
    all: z
        .boolean()
        .optional()
        .describe("可选。默认 false：只列启用中的；true：列出全部（含已停用及已失效）。"),
    project: z
        .string()
        .optional()
        .describe("可选。默认当前项目。"),
});

export type ListCronerInput = z.infer<typeof inputSchema>;

export interface ListCronerOutput {
    projectPath: string;
    entries: CronerEntry[];
}

export const listCronerTool: ToolDefinition<
    ListCronerInput,
    ListCronerOutput
> = {
    name: "list_croner",
    description:
        "列出当前项目的定时任务。默认只返回启用中的；all=true 时含已停用。",
    inputSchema,
    execute: async ({ all, project }) => {
        const projectPath = await resolveCronerProjectPath(project);
        const entries = appLife.croner.listByProject(projectPath, {
            enabled: all ? undefined : true,
        });
        return { projectPath, entries };
    },
};
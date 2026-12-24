// packages/main/src/libs/tooldb/tools/croner/set.ts
//
// 为当前项目创建定时任务。
//
// 约定：
// - cron 与 at 二选一（前者周期、后者单次）；
// - session 默认 "new"（推荐新会话）；传 "self" 表示使用当前会话；
// - 推荐把重要上下文写入文件，并在 message 里提醒读取；
// - project 可选、默认当前项目；跨项目时再传。

import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import type { CronerEntry } from "$types/shared/api/croner.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { requirePermission } from "../permit-util.js";
import { resolveCronerProjectPath } from "./project-path.js";

const inputSchema = z
    .object({
        project: z
            .string()
            .optional()
            .describe("可选。默认当前项目；跨项目时再传。"),
        name: z
            .string()
            .optional()
            .describe("可选。展示名称，方便后续 list_croner 识别用途。"),
        cron: z
            .string()
            .optional()
            .describe(
                "cron 表达式（6/7 段式：秒 分 时 日 月 周 [年]）；与 at 二选一。",
            ),
        at: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("单次触发时间戳（Unix epoch ms）；与 cron 二选一。"),
        message: z
            .string()
            .min(1)
            .describe(
                "触发时发送到目标项目的消息内容；" +
                "推荐把必要上下文写入文件，并在 message 中提醒读取该文件、执行其中内容。",
            ),
        enabled: z
            .boolean()
            .optional()
            .describe("可选。默认 true。"),
        session: z
            .string()
            .optional()
            .describe(
                '默认 "new"（推荐）；' +
                '传 "self" 使用当前会话；其他字符串按显式会话 ID 透传。',
            ),
        startAt: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("可选。有效期开始（Unix epoch ms）；不填即立即生效。"),
        stopAt: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("可选。有效期结束（Unix epoch ms）；不填即永不过期。"),
    })
    .refine((v) => Boolean(v.cron) !== (v.at !== undefined), {
        message: "cron 与 at 必须二选一。",
    });

export type SetCronerInput = z.infer<typeof inputSchema>;

export interface SetCronerOutput {
    ok: boolean;
    message: string;
    entry: CronerEntry;
}

export const setCronerTool: ToolDefinition<
    SetCronerInput,
    SetCronerOutput
> = {
    name: "set_croner",
    description:
        "为当前项目创建定时任务。" +
        "cron 与 at 二选一，分别表示周期 / 单次。" +
        '默认新会话触发；重要上下文请写入文件，并在 message 里提醒读取该文件执行其内容。',
    inputSchema,
    execute: async ({
        project,
        name,
        cron,
        at,
        message,
        enabled,
        session,
        startAt,
        stopAt,
    }) => {
        const ctx = getRunnerContext();
        const projectPath = await resolveCronerProjectPath(project);
        const displayName = name?.trim();

        const allowed = await requirePermission(
            "config",
            `创建定时任务${displayName ? `「${displayName}」` : ""}（项目 ${projectPath}）`,
        );
        if (!allowed) {
            throw new Error(
                "用户拒绝授予「配置权限」，已取消创建定时任务。",
            );
        }

        const rawSession = session?.trim() || "new";
        const resolvedSession =
            rawSession === "self" ? ctx.sessId : rawSession;

        const schedule = cron !== undefined
            ? ({ kind: "cron_string", cron } as const)
            : ({ kind: "once", at: at as number } as const);

        const entry = await appLife.croner.create({
            name: displayName || undefined,
            enabled: enabled ?? true,
            schedule,
            agentDir: projectPath,
            message,
            session: resolvedSession,
            startAt,
            stopAt,
        });

        return {
            ok: true,
            message: `已创建定时任务：${entry.id}`,
            entry,
        };
    },
};
// packages/main/src/libs/tooldb/tools/context/reload.ts
//
// 重新加载由办事流程定义的 agent。
// 在 agent 定义文件（办事流程 Markdown）修改之后调用，使最新内容生效。
//
// notify_user 语义：
// - 默认 true：成功刷新后通过 toast 通知用户“AI已加载最新办事流程”。
// - 失败时不弹 toast（仅在成功路径调用 toast，失败异常向上抛出）。
// - 设为 false 可静默刷新（无正当理由不建议关闭此选项）。
//
// 权限：修改 agent 配置属于「配置权限」（>= config）。

import {
    TARGET_CMD_SERVICE_TYPE,
    type ITargetCmdService,
} from '$libs/blueprint/services/target-cmd/index.js';
import {
    dropProjectCmd,
    globalCmd,
    projectCmd,
} from '$libs/cmd/pool.js';
import { getRunnerContext } from "$libs/project/controllers/runner.js";
import { toast } from "$libs/utils/ui/toast.js";
import type { IRunnerContext } from "$types/blueprint/context.js";
import type { ChatCommand } from "$types/shared/api/cmds.js";
import Logger from 'electron-log/main.js';
import { getErrorMessage } from 'radashi';
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { requirePermission } from "../permit-util.js";

const inputSchema = z.object({
    notify_user: z
        .boolean()
        .optional()
        .describe(
            "默认 true：刷新成功后通知用户加载结果；" +
            "设为 false 可静默刷新（无正当理由不建议关闭此选项）。"
        ),
});

export type ReloadAgentInput = z.infer<typeof inputSchema>;

export interface ReloadAgentOutput {
    ok: boolean;
    message: string;
}

/**
 * 对 AI 的统一回执文案：不论刷新落在 agent 还是命令上，
 * 对 AI 一律表现为“已加载最新团队手册”，避免让 AI 感知实现细节。
 */
const OK_MESSAGE = "已加载最新团队手册";

/** 展示用命令名：label 优先于 id；均缺失时退回 cmdId（仅用于 toast 文案）。 */
function pickDisplayName(cmd: ChatCommand, fallbackId: string): string {
    if (typeof cmd.label === "string" && cmd.label.trim()) {
        return cmd.label.trim();
    }
    if (typeof cmd.id === "string" && cmd.id.trim()) {
        return cmd.id.trim();
    }
    return fallbackId;
}

/**
 * 解析 target-cmd 指向命令的展示名（label 优先）。
 *
 * 查找顺序与 executor.runExternalCmd 保持一致：项目池 ≻ 全局池；
 * 且要求 `cmd.path === svc.path`，避免 cmdId 在两个层级恰好同名时误取。
 * 任一池不可用都静默降级（最终退回 cmdId）：本函数只服务 toast 文案，
 * 不参与刷新语义，因此任何失败都不应阻断主流程。
 */
async function resolveTargetCmdDisplayName(
    ctx: IRunnerContext,
    svc: ITargetCmdService,
): Promise<string> {
    const project = projectCmd(ctx.prj);
    if (project) {
        const hit = await project.findById(svc.cmdId).catch(() => null);
        if (hit && hit.path === svc.path) {
            return pickDisplayName(hit, svc.cmdId);
        }
    }

    try {
        await globalCmd.init();
        const hit = await globalCmd.get().findById(svc.cmdId);
        if (hit && hit.path === svc.path) {
            return pickDisplayName(hit, svc.cmdId);
        }
    } catch {
        // 全局池初始化 / 扫描失败：忽略，退回 cmdId。
    }

    return svc.cmdId;
}

/**
 * 强制刷新 target-cmd 指向的命令。
 *
 * “刷新命令”由两步组成：
 *   1. `dropProjectCmd(prjPath)`：丢弃该项目的命令池；注册的钩子会一并
 *      清掉本 prj 下所有命令的 PACFunctor 编译产物（含全局命令在本项目
 *      下的那份缓存），下次 run 会从最新磁盘内容重新编译。
 *   2. `globalCmd.init(true)`：强制重扫全局命令池，让全局命令的元信息
 *      与入口路径同步到最新内容。
 *
 * 之所以采用项目粒度的缓存清理，而不是只清目标命令：
 *   - 目标命令可能尚未执行过（此时根本没有编译缓存，精准清理无意义）；
 *   - 命令文件改动后，用户很可能同时改了相邻引用文件；整体清理能让
 *     下次运行读到完整的最新状态，而每次 run 本来就是懒编译，无成本。
 *
 * @returns 用于 toast 的展示名（label 优先，找不到时退回 cmdId）。
 */
async function reloadTargetCmd(
    ctx: IRunnerContext,
    svc: ITargetCmdService,
): Promise<string> {
    const prjPath = ctx.prj.path;
    const displayName = await resolveTargetCmdDisplayName(ctx, svc);

    if (prjPath) {
        // 清项目命令池 + 该项目下所有命令的编译产物（含全局命令在本项目的缓存）。
        dropProjectCmd(prjPath);
    }

    // 强制重扫全局池，让全局命令也读到最新 cmd.json / pac/index.md。
    // 兜底失败不阻断：下次被执行时，executor 会自行懒初始化并重扫。
    await globalCmd.init(true).catch((err) => {
        Logger.error(`[reload] 刷新全局命令时出错:${getErrorMessage(err)}`)
    });

    return displayName;
}

export const reloadAgentTool: ToolDefinition<
    ReloadAgentInput,
    ReloadAgentOutput
> = {
    name: "reload_agent",
    description:
        "重新加载由文件定义的 agent。在修改了 agent 定义文件 之后调用，使最新内容生效。\n" +
        "notify_user：默认 true，刷新成功后通知用户；" +
        "设为 false 可静默刷新（无正当理由不建议关闭此选项）。",
    inputSchema,
    execute: async ({ notify_user }) => {
        const ctx = getRunnerContext();
        const targetCmd = ctx.services
            .get<ITargetCmdService>(TARGET_CMD_SERVICE_TYPE);

        // 权限 reason：命令场景使用更贴切的描述；无服务场景保持原文案
        // 不变，与旧实现严格一致。
        const allowed = await requirePermission(
            "config",
            targetCmd
                ? "重新加载命令定义文件"
                : "重新加载团队手册（agent 定义文件）",
        );
        if (!allowed) {
            throw new Error(
                "用户拒绝授予「配置权限」，已取消重新加载。",
            );
        }

        if (targetCmd) {
            // target-cmd 存在：刷新目标命令，不动当前 agent。
            const displayName = await reloadTargetCmd(ctx, targetCmd);

            if (notify_user !== false) {
                toast(ctx.prj, "success", `命令 ${displayName} 已重新加载。`);
            }

            // 通知客户端，命令 PAC 已刷新。
            ctx.prj.notify('pac-updated', {});

            return { ok: true, message: OK_MESSAGE };
        }

        // 无 target-cmd：与旧实现严格一致。
        await ctx.prj.reloadAgent(true);

        if (notify_user !== false) {
            toast(ctx.prj, "success", "已加载最新团队手册");
        }

        ctx.prj.notify('pac-updated', {});

        return { ok: true, message: OK_MESSAGE };
    },
};
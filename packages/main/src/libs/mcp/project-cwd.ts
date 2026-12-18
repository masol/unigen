// packages/main/src/libs/mcp/project-cwd.ts
//
// MCP 本地进程的工作目录解析。
//
// 解析顺序（按需求）：
//   1. `acquireProjectWithNull()?.path` —— 当前请求所属项目的路径；
//   2. `configService().get("task_dir")` —— 无活动项目时的兜底任务目录；
//   3. 仍为空 → 返回 `{ source: "none" }`，由调用方告警但不阻断执行。
//
// 设计边界：
//   - 本文件**只解析**，不弹 toast。告警去重由连接池统一处理，避免在
//     不同调用点重复 toast；
//   - 动态 import `store`，避免 mcp 底层静态依赖 store 形成层间循环；
//   - `acquireProjectWithNull` 通过静态 import 使用（notify.ts 已有同类
//     依赖路径）；调用处 try/catch，防止项目上下文尚未初始化时中断；
//   - 不把结果缓存为模块级全局：cwd 必须反映“请求发生时”的项目上下文，
//     同一 MCP server 会在不同项目之间切换。

import { acquireProjectWithNull } from "$libs/project/acquire.js";
import Logger from "electron-log/main.js";

export type McpProjectCwdSource = "project" | "task_dir" | "none";

export interface ResolvedMcpProjectCwd {
    cwd?: string;
    source: McpProjectCwdSource;
}

function normalizeCwd(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * 解析当前调用对应的项目工作目录。
 *
 * 注意：返回的 `source` 仅用于日志 / 诊断；连接池只关心 `cwd` 是否存在。
 */
export async function resolveMcpProjectCwd(): Promise<ResolvedMcpProjectCwd> {

    const projectCwd = acquireProjectWithNull()?.path;
    if (projectCwd) {
        return { cwd: projectCwd, source: "project" };
    }

    try {
        const { configService } = await import("$libs/store/index.js");
        const taskDir = normalizeCwd(configService().get("task_dir"));
        if (taskDir) {
            return { cwd: taskDir, source: "task_dir" };
        }
    } catch (error) {
        Logger.debug(
            `[MCP] 读取 task_dir 失败: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
    }

    return { source: "none" };
}
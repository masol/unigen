import type { ChatCommandBase as ChatCommand } from "@app/main/types";

/**
 * 复导出——保证本目录内部只依赖 `./types`，不直接触碰 store 的具名导入。
 */
export type { ChatCommand };

/**
 * 外援种类。
 *
 * 与 `project-type` 的 `ScopeFilter` 字面一致（`"builtin" | "user"`），
 * 语义对接到 `ChatCommandBase.userCmd`：
 * - `"builtin"`：`userCmd !== true`，随应用提供的全局外援；
 * - `"user"`：`userCmd === true`，用户自行上传安装的全局外援。
 */
export type CommandKind = "builtin" | "user";

/** 来源筛选；`'all'` 表示不过滤来源。 */
export type ScopeFilter = "all" | CommandKind;

/** UI 用的网格项：命令 + 其种类（内置 / 我的）。 */
export type CommandItem = {
    command: ChatCommand;
    kind: CommandKind;
};
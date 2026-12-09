import type { CommandOrigin } from "$lib/store/local/commands.store.svelte";
import type { ChatCommandBase as ChatCommand } from "@app/main/types";

/**
 * 复导出——保证本目录内部只依赖 `./types`，不直接触碰 store 的具名导入，
 * 便于日后将「外援」概念整体抽走到别处。
 */
export type { ChatCommand, CommandOrigin };

/** 来源筛选；`'all'` 表示不过滤来源。 */
export type ScopeFilter = "all" | CommandOrigin;

/** UI 用的网格项：命令 + 其来源（与 `commandsStore.filter` 单来源结果组合使用）。 */
export type CommandItem = {
    command: ChatCommand;
    origin: CommandOrigin;
};
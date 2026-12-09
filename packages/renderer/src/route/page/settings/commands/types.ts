// packages/renderer/src/route/page/settings/commands/types.ts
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

/**
 * 用户可编辑的命令字段集合，与 `commandsStore.update` 的入参保持一致。
 * 复用 store 的具名导出，避免此处与 store 出现两份定义而漂移。
 */
export type { CommandEditablePatch } from "$lib/store/local/commands.store.svelte";

/**
 * 命令编辑器返回的结果。
 *
 * 仅在用户点击「保存」并通过本地校验（dirty 且必填项齐全）时回传；
 * 调用方拿到结果后应先关闭对话框，再调用 `commandsStore.update`——这一顺序
 * 用于规避「对话框内触发列表刷新」导致的视觉/状态冲突（参考
 * `ProjectTypeEditorDialog` 中 `handlePublish` 的做法）。
 */
export type CommandEditorResult = {
    id: string;
    label: string;
    icon: string;
    desc: string;
};
// packages/main/src/libs/tooldb/tools/meta-tools/registry.ts
import { builtinId } from "../../naming.js";
import {
    compactContextToolName,
    invokeToolName,
    loadSkillToolName,
    queryAllKnowledgeToolName,
    queryKnowledgeToolName,
    searchKnowledgeBasesToolName,
    searchSkillsToolName,
    searchToolsToolName,
} from "./names.js";

/**
 * 框架 meta 工具名集合。
 *
 * 这些工具由框架直接挂载，不进入 searchsrv 的 tool 检索表：
 * - 避免搜索结果自指；
 * - 避免 invoke_tool 间接调用 meta 工具；
 * - query_all_knowledge 等能力属于框架召回链路，不应作为业务工具被检索。
 *
 * 关于 `compact_context`：
 * - 它由 `executeAgent` 在每次 run 内**动态注入**到本 agent 的 ToolSet，
 *   语义依赖 executeAgent 的 `pendingCompact` 闭包；
 * - 一旦通过 tooldb 查询到（典型是走 `invoke_tool` 直连 meta），
 *   拿到的 `meta.execute` 里的 `onCompact` 就是**孤儿闭包**——
 *   登记"成功"，但 prepareStep 读不到，静默失效；
 * - 因此把它列入 metaToolNames：
 *   - `search_tools` / `syncToolsToSearchDB` 会过滤掉它，让模型无法
 *     通过检索路径拿到它的 id；
 *   - `invoke_tool` 会在 `builtinId(...)` 判定中显式拒绝，并给模型
 *     "直接调用 tools.compact_context" 的明确指引。
 */
export const metaToolNames = [
    searchToolsToolName,
    invokeToolName,
    searchSkillsToolName,
    loadSkillToolName,
    searchKnowledgeBasesToolName,
    queryKnowledgeToolName,
    queryAllKnowledgeToolName,
    compactContextToolName,
] as const;

export type MetaToolName = (typeof metaToolNames)[number];

const metaToolIds = new Set(metaToolNames.map((name) => builtinId(name)));

/** 判断某个全局工具 id 是否属于框架 meta 工具。 */
export function isMetaToolId(id: string): boolean {
    return metaToolIds.has(id);
}

/** 只读快照，便于外部展示或调试。 */
export function getMetaToolIds(): ReadonlySet<string> {
    return metaToolIds;
}
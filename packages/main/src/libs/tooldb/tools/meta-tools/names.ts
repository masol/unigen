// packages/main/src/libs/tooldb/tools/meta-tools/names.ts
export const searchToolsToolName = "search_tools";
export const invokeToolName = "invoke_tool";

export const searchSkillsToolName = "search_skills";
export const loadSkillToolName = "load_skill";
export const searchKnowledgeBasesToolName = "search_knowledge_bases";
export const queryKnowledgeToolName = "query_knowledge";
export const queryAllKnowledgeToolName = "query_all_knowledge";

/**
 * PAC 专用的上下文压缩工具。
 *
 * 由 `executeAgent` 在每次 run 内**动态注入**到本 agent 的 ToolSet 中；
 * 语义依赖 `executeAgent` 的 `pendingCompact` 闭包，**不**是全局可寻址的
 * 元工具。之所以在 names.ts 里登记、并在 registry.ts 的 `metaToolNames`
 * 中列入：
 *   1. `search_tools` 通过 `isMetaToolId` 过滤它，避免它进入检索结果；
 *   2. `syncToolsToSearchDB` 通过同样的过滤，避免它被写入检索表；
 *   3. `invoke_tool` 通过 `builtinId(COMPACT_CONTEXT_TOOL_NAME)` 显式拒绝，
 *      给模型"直接用 tools.compact_context"的明确指引。
 *
 * 不加这份登记的后果（**当前未修复前的真实 bug**）：
 *   - `getMetaTools` 里挂了它、`ensureMetaTools` 也写了 registry，
 *     但 `isMetaToolId` 不认识它 → `searchTools` / `syncToolsToSearchDB`
 *     都会把它当成业务工具；
 *   - `invoke_tool` 拿到它的 `meta.execute` 后老老实实执行 →
 *     `onCompact` 是孤儿闭包 → 静默 applied:true 但 prepareStep 读不到。
 */
export const compactContextToolName = "compact_context";
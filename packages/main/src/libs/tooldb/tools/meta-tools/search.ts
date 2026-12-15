// packages/main/src/libs/tooldb/tools/meta-tools/search.ts
import { ensureSearch } from "$libs/utils/requirement/helper.js";
import { z } from "zod";
import type { ToolDBFacade, ToolDefinition } from "../../type.js";
import { searchToolsToolName } from "./names.js";
import type { ToolListingOutput } from "./schema.js";
import { buildInvocationSpec } from "./schema.js";

export { searchToolsToolName };

/**
 * 横向 re-export：`InvocationSpec` / `ToolListingItem` / `ToolListingOutput`
 * 已由 schema.ts 提供。这里保留 re-export，是为了兼容既有从
 * `./search.js` 导入这些类型的调用方。
 */

    export type {
        InvocationSpec,
        ToolListingItem,
        ToolListingOutput
    } from "./schema.js";

/**
 * `search_tools` 的输出类型。
 *
 * 语义上等价于 `ToolListingOutput`（`ensure_mcp` 也返回同结构），
 * 保留 `SearchOutput` 名称是为了兼容既有调用方。
 */
export type SearchOutput = ToolListingOutput;

const searchInputSchema = z.object({
    query: z
        .string()
        .min(1)
        .describe(
            "要完成的动作的自然语言描述，例如：'抓取网页内容并转为 markdown'。" +
            "检索范围是**当前已激活且可调用**的工具池" +
            "（内建工具 + 已安装并启用中的 MCP 工具）；" +
            "要检索**尚未安装**、可安装的 MCP 服务，请改用 search_mcp。",
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("最多返回的工具数，默认 8"),
    // searchInternet: z
    //     .boolean()
    //     .optional()
    //     .describe(
    //         `Whether to also search the public internet mcp catalog. Default false. ` +
    //         `When true, results may include tools whose id starts with "webtool:". ` +
    //         `Load them with load_too exactly like local skills.`,
    //     ),
});

export type SearchInput = z.infer<typeof searchInputSchema>;

const NO_RESULT_HINT =
    "没有找到匹配的已激活工具。请按**一次性、有终止条件**的流程推进，" +
    "不要用同义/近义关键词反复重试 search_tools，也不要在 search_tools 与 search_mcp 之间循环：" +
    "1) 下一步最多调用一次 search_mcp，用该能力描述检索**可安装**的 MCP 服务；" +
    "若命中，选择最匹配的候选并调用 ensure_mcp（id 原样传入），" +
    "ensure_mcp 会安装/启用/同步，并返回与本工具结构一致的工具清单，" +
    "随后直接用 invoke_tool 调用，**无需再 search_tools**。" +
    "2) 若 search_mcp 也无命中，说明当前已激活工具池与可安装目录都未覆盖该能力：" +
    "此时**不要**回到 search_tools 重搜，也不要反复 search_mcp；" +
    "请把任务拆解为现有工具可覆盖的子任务，或用**明显不同**的能力方向最多再检索一次，" +
    "仍无结果则停止搜索并向用户说明缺少所需能力/需要配置新服务。";

export function createSearchToolDef(
    toolDB: ToolDBFacade,
): ToolDefinition<SearchInput, SearchOutput> {
    return {
        name: searchToolsToolName,
        description:
            "用自然语言检索当前**已激活且可调用**的工具池" +
            "（内建工具 + 已安装并启用中的 MCP 工具）。" +
            "这是发现工具的第一入口：先查已激活工具；只有确认没有覆盖目标能力时，才改用 search_mcp 查可安装 MCP。" +
            "描述你想完成的**动作**（而非工具名）。" +
            "可并行发起少量（如 2-3 个）聚焦不同能力的 search_tools 调用并合并结果；" +
            "一旦有工具能覆盖目标，立即用 invoke_tool 调用，不要为搜索而搜索。" +
            "返回按相关度排序的工具列表，每项含 id/name/description/source/invocation；" +
            "id 是全局唯一调用标识（形如 builtin::xxx 或 mcp::serverId::name），" +
            "调用具体工具时必须把返回的 id 原样传给 invoke_tool，" +
            "不要用 name 或 llmName 代替。" +
            "启用 Rerank 时还会带 score（仅作参考，不具备跨查询可比性）。" +
            "如果本工具搜不到想要的工具，调用一次 search_mcp 检索尚未激活的 MCP 服务；" +
            "若 search_mcp 命中，再通过 ensure_mcp 激活并获取工具。" +
            "不要用同义关键词反复重搜 search_tools，也不要在 search_tools 与 search_mcp 之间循环。",
        inputSchema: searchInputSchema,
        execute: async ({ query, limit }) => {
            await ensureSearch();

            const hits = await toolDB.searchTools(query, {
                limit: limit ?? 8,
            });

            if (hits.length === 0) {
                return {
                    tools: [],
                    hint: NO_RESULT_HINT,
                };
            }

            const tools = await Promise.all(
                hits.map(async (meta) => ({
                    id: meta.id,
                    name: meta.name,
                    description: meta.description,
                    source: meta.source,
                    ...(typeof meta.rerankScore === "number"
                        ? { score: meta.rerankScore }
                        : {}),
                    invocation: await buildInvocationSpec(meta),
                })),
            );

            return {
                tools,
                guidance:
                    "优先从本次结果中选择能覆盖目标的工具，并立即用 invoke_tool 调用；" +
                    "实际调用时 id 必须原样使用本结果中的完整 id（形如 builtin::xxx / mcp::serverId::name），" +
                    "args 必须按 invocation.inputSchema 组织；不要凭 name/description 猜测参数。" +
                    "可并行发起少量 search_tools 调用以覆盖不同子能力，但一旦命中就应执行，不要为搜索而搜索。" +
                    "score 仅作相关度参考，不具备跨查询可比性，不要作为判断是否相关的绝对依据。" +
                    "只有确认本次结果无法覆盖目标能力时，才调用一次 search_mcp 检索可安装的 MCP 服务，" +
                    "再通过 ensure_mcp 安装并获取工具；不要在 search_tools 与 search_mcp 之间循环。",
            };
        },
    };
}
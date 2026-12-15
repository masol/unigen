// packages/main/src/libs/tooldb/tools/meta-tools/search-mcp.ts
import { getGlobalSearchDB } from "$libs/searchsrv/global-search-db.js";
import { ensureSearch } from "$libs/utils/requirement/helper.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { ensureMcpToolName } from "./ensure-mcp.js";

export const searchMcpToolName = "search_mcp";

const searchMcpInputSchema = z.object({
    query: z
        .string()
        .min(1)
        .describe(
            "要完成的动作或所需能力的自然语言描述，例如：'浏览器自动化'、" +
            "'读取本地数据库并查询'、'访问 GitHub 仓库'。" +
            "用**能力描述**检索可安装的 MCP 服务；不要写具体的 serverId、包名或工具名。" +
            "本工具应在 search_tools 未命中后调用。",
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("最多返回的 MCP 服务数，默认 8"),
});

export type SearchMcpInput = z.infer<typeof searchMcpInputSchema>;

export interface SearchMcpItem {
    /** 传给 ensure_mcp 的 id。 */
    id: string;
    name: string;
    description: string;
    /**
     * 启用 Rerank 时的精排分数，越大越相关；未启用时不出现。
     *
     * 仅供相关度参考，不具备跨查询可比性，不要作为“是否相关”的绝对判断。
     */
    score?: number;
    /** 下一步激活该 MCP 的调用方式。 */
    activation: {
        callWith: string;
        args: { id: string };
    };
}

export interface SearchMcpOutput {
    mcps: SearchMcpItem[];
    guidance?: string;
    hint?: string;
}

const NO_MCP_RESULT_HINT =
    "没有找到匹配的可安装 MCP 服务。不要用同义/近义关键词反复重试 search_mcp，" +
    "也不要回到 search_tools 形成 search_tools ↔ search_mcp 循环。" +
    "search_mcp 应在 search_tools 未命中后调用；因此本结果为空时，" +
    "应视为“已激活工具池 + 可安装目录”均未覆盖该能力。" +
    "请把任务拆解为现有工具可组合覆盖的子任务，或用**明显不同**的能力方向最多再检索一次；" +
    "仍无结果则停止搜索，并向用户说明缺少所需能力/需要配置新服务。";


export const SearchMcpToolDef: ToolDefinition<
    SearchMcpInput,
    SearchMcpOutput
> = {
    name: searchMcpToolName,
    description:
        "使用时机：先调用 search_tools；仅当已激活工具池没有覆盖目标能力时，才调用本工具。" +
        "检索**尚未安装、但可安装**的 MCP 服务（catalog），" +
        "用自然语言描述你想完成的能力。" +
        "返回候选 MCP 服务列表，每项含 id/name/description 与 activation；" +
        "选中一个候选后，调用 ensure_mcp 并把返回的 id 原样传入——" +
        "ensure_mcp 会完成安装/启用/同步，并返回与 search_tools **完全一致**的工具列表" +
        "（每项含 id/name/description/source/invocation），" +
        "因此拿到结果后可直接用 invoke_tool 调用这些工具，**无需再走 search_tools**。" +
        "本工具仅检索 catalog，不会安装或连接 MCP；要真正使用工具，必须继续调用 ensure_mcp。" +
        "如果本工具搜不到候选服务，不要用同义关键词反复重试，也不要回到 search_tools 循环搜索；" +
        "应按失败提示拆解任务或停止，并向用户说明缺少所需能力。",
    inputSchema: searchMcpInputSchema,
    execute: async ({ query, limit }) => {
        await ensureSearch();

        const db = getGlobalSearchDB();
        if (!db.opened) {
            await db.open();
        }
        if (!db.opened) {
            return {
                mcps: [],
                hint:
                    "MCP catalog 检索库未就绪，无法检索可安装的 MCP 服务。" +
                    "请检查检索库初始化状态后重试；" +
                    "也可先用 search_tools 检查已有工具能否覆盖目标能力。",
            };
        }

        const rows = await db.mcpCatalog.searchMcpCatalog(query, {
            limit: limit ?? 8,
        });

        if (rows.length === 0) {
            return {
                mcps: [],
                hint: NO_MCP_RESULT_HINT,
            };
        }

        return {
            mcps: rows.map((row) => ({
                id: row.id,
                name: row.name,
                description: row.description,
                ...(typeof row.rerankScore === "number"
                    ? { score: row.rerankScore }
                    : {}),
                activation: {
                    callWith: ensureMcpToolName,
                    args: { id: row.id },
                },
            })),
            guidance:
                "选中候选 MCP 服务后，调用 ensure_mcp 并把本工具返回的 id 原样传入。" +
                "ensure_mcp 会完成安装/启用/同步，并返回与 search_tools **结构一致**的工具列表" +
                "（每项含 id/name/description/source/invocation）；" +
                "拿到之后就可以直接用 invoke_tool 调用这些工具，**无需再走一次 search_tools**。" +
                "score 仅作相关度参考，不具备跨查询可比性，不要作为判断是否相关的绝对依据。" +
                "如果本工具返回的候选都不匹配，**不要**用同义关键词反复重试 search_mcp，" +
                "也不要回到 search_tools 形成循环；" +
                "请用**明显不同**的能力方向最多再检索一次，或拆解任务/告知用户缺少所需能力。",
        };
    },
};

// packages/main/src/libs/tooldb/tools/meta-tools/ensure-mcp.ts
import type { McpRouteService } from "$libs/mcp/api.js";
import type { McpToolDescriptor } from "$libs/mcp/type.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDBFacade, ToolDefinition, ToolMeta } from "../../type.js";
import { errorMessage } from "./error.js";
import {
    buildInvocationSpec,
    type ToolListingItem,
    type ToolListingOutput,
} from "./schema.js";

export const ensureMcpToolName = "ensure_mcp";

const ensureMcpInputSchema = z.object({
    id: z
        .string()
        .min(1)
        .describe(
            "使用 search_mcp 返回的 id（推荐），或 MCP 标识" +
            "（mcp:<serverId>:* / mcp::<serverId>::<toolName>）。" +
            "ensure_mcp 会激活该 MCP server（安装、启用、同步到工具库），" +
            "并返回其可用工具列表。请原样传入，不要自行拼接/猜测 serverId；" +
            "不要用同一 id 在失败后反复重试。",
        ),
    limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe(
            "最多返回的工具数，默认 20。MCP server 工具很多时可调大。",
        ),
});

export type EnsureMcpInput = z.infer<typeof ensureMcpInputSchema>;

interface ResolvedMcpTarget {
    serverId: string;
    ensureIdentifier: string;
}

function resolveMcpTarget(input: string): ResolvedMcpTarget {
    const id = input.trim();
    if (!id) {
        throw new Error("MCP id 不能为空。");
    }

    if (id.startsWith("mcp::")) {
        const parts = id.split("::");
        const serverId = parts[1]?.trim();
        if (!serverId) {
            throw new Error(`无法从 MCP 标识中解析 serverId: ${input}`);
        }
        return {
            serverId,
            ensureIdentifier: `mcp:${serverId}:*`,
        };
    }

    if (id.startsWith("mcp:")) {
        const parts = id.split(":");
        const serverId = parts[1]?.trim();
        if (!serverId) {
            throw new Error(`无法从 MCP 标识中解析 serverId: ${input}`);
        }
        return {
            serverId,
            ensureIdentifier: `mcp:${serverId}:*`,
        };
    }

    // search_mcp 返回的 catalog id 默认即 serverId。
    return {
        serverId: id,
        ensureIdentifier: `mcp:${id}:*`,
    };
}

function mcpToolId(serverId: string, toolName: string): string {
    return `mcp::${serverId}::${toolName}`;
}

async function resolveToolMeta(
    toolDB: ToolDBFacade,
    route: McpRouteService,
    serverId: string,
    descriptor: McpToolDescriptor,
): Promise<ToolMeta | null> {
    const id = mcpToolId(serverId, descriptor.name);
    const meta = await toolDB.getToolMeta(id);
    if (meta) return meta;

    // ensureMcpServer 的“下游同步”会将工具写入 tooldb；这里的兜底用于
    // 极短的可见性延迟或单工具路径。McpToolBinding 与 ToolMeta 结构兼容。
    try {
        const binding = await route.ensureTool(id, {
            reason: "tooldb.meta.ensure_mcp",
        });
        return (binding as unknown as ToolMeta | null) ?? null;
    } catch {
        return null;
    }
}

export function createEnsureMcpToolDef(
    toolDB: ToolDBFacade,
): ToolDefinition<EnsureMcpInput, ToolListingOutput> {
    return {
        name: ensureMcpToolName,
        description:
            "使用时机：仅当 search_tools 未命中、且 search_mcp 返回候选后调用；" +
            "或你已从 search_mcp 获得明确的 MCP 标识。" +
            "安装/启用并同步 search_mcp 返回的 MCP 服务，随后返回该服务当前可用的工具列表。" +
            "返回结构与 search_tools **完全一致**（每项含 id/name/description/source/invocation），" +
            "因此拿到结果后可直接用 invoke_tool 调用这些工具，**无需再走一次 search_tools**。" +
            "参数 id 使用 search_mcp 返回的 id（推荐），或 mcp:<serverId>:* / " +
            "mcp::<serverId>::<toolName> 形式的 MCP 标识；" +
            "如果你已经确定某个 serverId，也可以直接用 mcp:<serverId>:* 形式激活它。" +
            "不要用同一 id 在失败后反复重试，也不要在 ensure_mcp/search_tools/search_mcp 之间循环；" +
            "失败提示中会给出下一步方向。",
        inputSchema: ensureMcpInputSchema,
        execute: async ({ id, limit }) => {
            let target: ResolvedMcpTarget;
            try {
                target = resolveMcpTarget(id);
            } catch (error) {
                return {
                    tools: [],
                    hint:
                        `${errorMessage(error)} ` +
                        "请使用 search_mcp 返回的 id 直接传入，" +
                        "或使用 mcp:<serverId>:* 完整形式；不要自行拼接/猜测 serverId。" +
                        "若没有有效 id，请重新 search_mcp 一次获取候选；不要凭猜测反复 ensure_mcp。",
                };
            }

            let route: McpRouteService;
            try {
                route = appLife.mcpRoute;
                await route.ensureTool(target.ensureIdentifier, {
                    reason: "tooldb.meta.ensure_mcp",
                });
            } catch (error) {
                return {
                    tools: [],
                    hint:
                        `MCP 激活失败: ${errorMessage(error)}。` +
                        "请确认 id 来自 search_mcp，或检查该 MCP 服务是否可安装/启用；" +
                        "不要用相同 id 反复重试 ensure_mcp。" +
                        "如果 search_mcp 还返回了其他候选，最多换一个候选重试；" +
                        "否则停止并说明该服务无法激活，" +
                        "不要回到 search_tools/search_mcp 形成循环。",
                };
            }

            let descriptors: McpToolDescriptor[];
            try {
                descriptors = await route.discoverTools(target.serverId);
            } catch (error) {
                return {
                    tools: [],
                    hint:
                        `MCP server [${target.serverId}] 已激活，但读取工具列表失败: ` +
                        `${errorMessage(error)}。请检查 MCP 连接状态后最多重试一次 ensure_mcp；` +
                        "如仍失败，可重新 search_mcp 换一个候选（最多换一个），" +
                        "不要对同一 serverId 反复 ensure_mcp，也不要在 ensure_mcp/search_mcp 之间循环。",
                };
            }

            if (descriptors.length === 0) {
                return {
                    tools: [],
                    hint:
                        `MCP server [${target.serverId}] 已激活，但没有发现可用工具。` +
                        "请检查该 MCP server 的实现或稍后最多重试一次 ensure_mcp；" +
                        "如仍为空，可重新 search_mcp 换一个候选（最多换一个），" +
                        "不要对同一 serverId 反复 ensure_mcp，也不要在 ensure_mcp/search_mcp 之间循环。",
                };
            }

            const max = limit ?? 20;
            const selected = descriptors.slice(0, max);
            const tools: ToolListingItem[] = [];

            for (const descriptor of selected) {
                const meta = await resolveToolMeta(
                    toolDB,
                    route,
                    target.serverId,
                    descriptor,
                );
                if (!meta) continue;

                tools.push({
                    id: meta.id,
                    name: meta.name,
                    description: meta.description,
                    source: meta.source,
                    ...(typeof meta.rerankScore === "number"
                        ? { score: meta.rerankScore }
                        : {}),
                    invocation: await buildInvocationSpec(meta),
                });
            }

            if (tools.length === 0) {
                return {
                    tools: [],
                    hint:
                        `MCP server [${target.serverId}] 已激活，但工具尚未同步到工具库。` +
                        "请稍后最多重试一次 ensure_mcp；若仍无工具，" +
                        "不要反复 ensure_mcp/search_tools/search_mcp；" +
                        "请检查 MCP 下游同步是否正常，或向用户说明该服务暂不可用。",
                };
            }

            const skipped = selected.length - tools.length;
            const truncated = descriptors.length > selected.length;
            const hints: string[] = [];

            if (skipped > 0) {
                hints.push(
                    `${skipped} 个工具尚未同步到工具库，已跳过；` +
                    "已返回的工具可直接调用，不要因此立即重复 ensure_mcp；" +
                    "如确需缺失工具，最多稍后重试一次。",
                );
            }
            if (truncated) {
                hints.push(
                    `该 MCP server 共有 ${descriptors.length} 个工具，` +
                    `本次仅返回前 ${selected.length} 个；如需更多请提高 limit。`,
                );
            }

            return {
                tools,
                guidance:
                    "MCP 已激活并同步。现在可以直接通过 invoke_tool 调用上述工具，" +
                    "**无需再走 search_tools**；" +
                    "调用时 id 必须原样使用本结果中的完整 id" +
                    "（形如 mcp::serverId::toolName），args 必须按 invocation.inputSchema 组织。" +
                    "不要为了刷新列表或确认可用性反复 ensure_mcp。" +
                    "如后续确认上述工具确实未覆盖目标能力，可重新 search_mcp 换一个候选（最多换一个）；" +
                    "若仍无合适工具，拆解任务或向用户说明缺少所需能力，" +
                    "不要在 ensure_mcp/search_mcp/search_tools 之间循环。",
                ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
            };
        },
    };
}
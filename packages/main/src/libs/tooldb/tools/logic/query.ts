// packages/main/src/libs/tooldb/tools/prolog/query.ts
import { acquireProject } from "$libs/project/acquire.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    instanceId: z.string().default("default").describe(
        "Prolog 实例 id；缺省 'default'。" +
        "对应文件：<meta>/prolog/main.pl（default）或 main.<id>.pl。",
    ),
    query: z.string().min(1).describe(
        "Prolog goal，如 'ancestor(X, Y)'。变量首字母大写（或 _）；" +
        "带不带末尾句点都可以。支持标准 SWI-Prolog goal 语法（合取 / 内置谓词等）。",
    ),
    maxSolutions: z.number().int().positive().max(256)
        .default(16)
        .describe("最多返回多少解；超过上限时 truncated=true。"),
    once: z.boolean().default(false).describe(
        "只取首个解后停止（对应 Prolog once/1 语义）；此时 truncated 恒为 false。",
    ),
});

const outputSchema = z.object({
    solutions: z.array(z.object({
        bindings: z.record(z.string(), z.string()),
    })).describe(
        "命中的解；每条 bindings 为 变量名→值 的字符串映射。" +
        "无变量的 ground goal 若成立，返回一条 bindings={} 的解。",
    ),
    truncated: z.boolean().describe(
        "是否因 maxSolutions 截断（还存在未返回的解）。",
    ),
});

export const prologQueryTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "prolog_query",
    description:
        "用 SWI-Prolog 执行 goal，返回变量绑定。" +
        "\n- 数据来源：LLM 自己维护的 .pl 文件（<meta>/prolog/main.pl 或 main.<id>.pl）；" +
        "工具每次查询前会自动读取文件最新内容并注入推理引擎。" +
        "\n- 写入/删除不再提供专用工具：直接编辑对应 .pl 文件即可（可在文件中写注释）。" +
        "\n- 用于推导 'ancestor(X, Y)'、反查支撑 'parent(X, alice)'、约束验证。" +
        "\n- 无解 → solutions=[]（goal 不成立）；goal 语法错误或运行异常 → 工具报错（不会伪装成空解）。" +
        "\n- maxSolutions 限制解数，truncated=true 表示还有更多；once=true 只取首个解。",
    inputSchema,
    outputSchema,
    execute: async ({ instanceId, query, maxSolutions, once }) => {
        const prj = acquireProject();

        // instanceId 归一：与 SwiplManager 内部口径统一。
        const id = instanceId.trim() || "default";

        const instance = await appLife.swipl.ensureSwipl(prj.path, id);

        const result = await instance.query(query, { maxSolutions, once });

        return {
            solutions: result.solutions.map((s) => ({
                bindings: { ...s.bindings },
            })),
            truncated: result.truncated,
        };
    },
};
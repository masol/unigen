// packages/main/src/libs/tooldb/tools/prolog/query.ts
import { acquireProject } from "$libs/project/acquire.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    instanceId: z.string().default("default").describe(
        "Prolog 实例 id；缺省 'default'。",
    ),
    query: z.string().min(1).describe(
        "Prolog 查询文本，如 'ancestor(X, Y)'（不带末尾句点）。" +
        "支持标准 SWI-Prolog goal 语法（合取 / 规则引用 / 内置谓词等）。",
    ),
    maxSolutions: z.number().int().positive().max(256)
        .default(16)
        .describe(
            "最多返回多少解；超过上限时 truncated=true。",
        ),
    once: z.boolean().default(false).describe(
        "只取首个解后停止（对应 prolog once/1 语义）。",
    ),
});

const outputSchema = z.object({
    solutions: z.array(z.object({
        bindings: z.record(z.string(), z.string()),
    })).describe(
        "命中的解；每条 bindings 为 变量名→值 的字符串映射。",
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
        "用 SWI-Prolog 执行推理查询，返回变量绑定。" +
        "\n- 用于推导：'ancestor(X, Y)'、反查支撑 'parent(X, alice)'、约束验证 '可达(X, Y), \\+ blocked(X)'。" +
        "\n- 只读静态知识用 prolog_fetch；本工具做计算。" +
        "\n- query 不带末尾句点；Prolog 变量首字母大写。" +
        "\n- 无解返回 solutions=[]；超过 maxSolutions 时 truncated=true。",
    inputSchema,
    outputSchema,
    execute: async ({ instanceId, query, maxSolutions, once }) => {
        const prj = acquireProject();

        // instanceId 归一：与其它 prolog_* 工具及 SwiplManager 内部口径统一
        // （zod 的 .default() 只在 undefined 生效，挡不住 "" / 纯空白）。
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
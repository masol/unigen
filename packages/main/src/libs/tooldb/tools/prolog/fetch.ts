// packages/main/src/libs/tooldb/tools/prolog/fetch.ts
import { acquireProject } from "$libs/project/acquire.js";
import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import type { PrologClauseRow } from "$libs/project/controllers/drizzle/prolog.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    instanceId: z.string().default("default").describe(
        "Prolog 实例 id；缺省 'default'。多知识库项目可用不同实例隔离。",
    ),
    mode: z.enum(["all", "predicate", "headPrefix", "headContains"])
        .default("all")
        .describe(
            "检索范围。all=全量（默认）；predicate=按谓词名（functor）；" +
            "headPrefix=按 head 前缀；headContains=按 head 包含片段。",
        ),
    keyword: z.string().optional().describe(
        "检索关键字。predicate 例 'ancestor'；headPrefix 例 'parent('；" +
        "headContains 例 'alice'。mode='all' 时忽略。非 all 模式缺 keyword 时退回全量。",
    ),
});

const outputClause = z.object({
    head: z.string(),
    kind: z.enum(["fact", "rule"]),
    body: z.string().optional(),
    description: z.string().optional(),
    rationale: z.string().optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
});

const outputSchema = z.object({
    clauses: z.array(outputClause),
    /** 本次返回是否因为非 all 模式缺 keyword 被退回全量。 */
    fellBackToAll: z.boolean().optional(),
});

export const prologFetchTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "prolog_fetch",
    description:
        "精确读取 clause（只读，不推理）。" +
        "\n- mode='all'：全量（默认）。" +
        "\n- 'predicate'：按谓词名 / functor，如 'ancestor'。" +
        "\n- 'headPrefix'：按 head 前缀，如 'parent('。" +
        "\n- 'headContains'：按 head 含片段。" +
        "\n返回 { head, kind, body?, description?, rationale?, meta? }。" +
        "\n推导 / 求解用 prolog_query；语义 / 模糊检索用 prolog_search。",
    inputSchema,
    outputSchema,
    execute: async ({ instanceId, mode, keyword }) => {
        const prj = acquireProject();
        const prjDB = PrjDB.ensure(prj);

        // instanceId 归一：本工具直读 SQLite（元数据表按 instanceId 精确
        // 匹配），不经过 SwiplManager 的 trim 兜底。若不归一，LLM 传 ""
        // 时会在 `instance_id = ''` 上查出空结果 —— 而同样传 "" 的
        // prolog_assert 实际把数据写进了 'default'，表现为"写成功却读不到"。
        const id = instanceId.trim() || "default";

        // on demand：本项目可能从未写过 Prolog 事实/规则，db.sqlite 尚
        // 未创建；`listPrologClauses` 直接 `ensureDB()` 会抛 precondition。
        // `ensureOpen` 幂等 + O(1)，走 open(true) 建库 + 迁移，本工具返回
        // "clauses: []" 而不是基础设施错误。
        await prjDB.ensureOpen();

        const kw = keyword?.trim() ?? "";
        const useFilter = mode !== "all" && kw.length > 0;

        let rows: PrologClauseRow[];
        if (useFilter && mode === "predicate") {
            rows = prjDB.listPrologClausesByPredicate(id, kw);
        } else if (useFilter && mode === "headPrefix") {
            rows = prjDB.listPrologClausesByHeadPrefix(id, kw);
        } else if (useFilter && mode === "headContains") {
            rows = prjDB.searchPrologClausesByHeadContains(id, kw);
        } else {
            rows = prjDB.listPrologClauses(id);
        }

        const fellBackToAll = mode !== "all" && !useFilter;

        const clauses = rows.map((r) => ({
            head: r.head,
            kind: r.kind,
            ...(r.body !== null ? { body: r.body } : {}),
            ...(r.description !== null ? { description: r.description } : {}),
            ...(r.rationale !== null ? { rationale: r.rationale } : {}),
            ...(r.meta !== null && r.meta !== undefined ? { meta: r.meta } : {}),
        }));

        return {
            clauses,
            ...(fellBackToAll ? { fellBackToAll: true } : {}),
        };
    },
};
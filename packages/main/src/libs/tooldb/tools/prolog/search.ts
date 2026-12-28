// packages/main/src/libs/tooldb/tools/prolog/search.ts
import { acquireProject } from "$libs/project/acquire.js";
import { LanceDB } from "$libs/project/controllers/lance/index.js";
import { getPrologSyncService } from "$libs/prolog/sync.js";
import { throwPrecondition } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    instanceId: z.string().default("default").describe(
        "Prolog 实例 id；缺省 'default'。",
    ),
    query: z.string().min(1).describe(
        "自然语言查询 / 谓词名 / head 片段（语义 + 全文混合检索）。" +
        "例：'祖父关系'、'与 alice 有关的含祖先规则'、'parent(alice' 前缀等。" +
        "与 prolog_fetch 的精确匹配不同，本工具做模糊/语义召回。",
    ),
    limit: z.number().int().positive().max(50).default(10).describe(
        "返回条数上限；默认 10，最大 50。",
    ),
});

const outputClauseSchema = z.object({
    head: z.string(),
    kind: z.enum(["fact", "rule"]),
    body: z.string().optional(),
    description: z.string().optional(),
    rationale: z.string().optional(),
    score: z.number().optional(),
});

const outputSchema = z.object({
    clauses: z.array(outputClauseSchema).describe(
        "命中的 clause，按相关度降序。description / rationale 来自 metadata " +
        "字段（若存在）；score 仅当启用了 Rerank 时出现。",
    ),
});

export const prologSearchTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "prolog_search",
    description:
        "在 LanceDB 语义索引（向量 + FTS）中查找最相关的 clause。" +
        "\n\n- 用途：用自然语言 / 关键词粗定位，或不确定谓词名（functor）时先看相关条目。" +
        "\n- 精确查询用 prolog_fetch；推导用 prolog_query；写/删用 prolog_assert/retract。" +
        "\n- 检索前会自动同步 SQLite → LanceDB（若 dirty）；同步失败时降级到当前索引。" +
        "\n- 空结果时换关键词重试，或用 prolog_fetch 精确匹配。",
    inputSchema,
    outputSchema,
    execute: async ({ instanceId, query, limit }) => {
        const prj = acquireProject();
        const lanceDB = LanceDB.ensure(prj);

        // instanceId 归一：本工具的两处 instance 级寻址都直连存储，不经过
        // SwiplManager 的 trim 兜底：
        //   - `syncService.syncInstance(id)` 读 kv `prolog:sync:<id>`；
        //   - `table.searchClauses(id, ...)` 按 instance 分区过滤。
        // 传 "" 时会在 'prolog:sync:' 与空 instance 分区上操作，得到空结果；
        // 而 prolog_assert 传 "" 实际写入的是 'default'。
        const id = instanceId.trim() || "default";

        // on demand：先按需打开检索库，再判断是否可用。
        //
        // 说明：原代码直接 `if (!lanceDB.opened) throwPrecondition(...)`，
        // 意味着"任何依赖启动编排先 open 的场景"被当作 precondition 报错，
        // 与"被动 / create on demand"的设计冲突。改为先 ensureOpen 一次
        // （幂等 + 并发安全），若确实打不开（storage 故障、磁盘权限等）再
        // 走 precondition —— 此时才是真正需要上抛的失败。
        await lanceDB.ensureOpen();

        if (!lanceDB.opened) {
            throwPrecondition(
                "[Prolog] 检索库未打开，LanceDB 不可用；" +
                "请使用 prolog_fetch 进行精确查询。",
            );
        }

        // read-through sync：检索前同步（dirty=false 时 O(1) 跳过）。
        // 同步失败不阻塞检索——宁可返回"当前索引可能略 stale"的结果，
        // 也别让 LLM 空手而归。
        try {
            const syncService = getPrologSyncService(prj);
            await syncService.syncInstance(id);
        } catch (err) {
            Logger.warn(
                `[Prolog] prolog_search 前同步失败（instance=${id}），` +
                `继续用当前索引检索:`,
                err,
            );
        }

        const table = lanceDB.search.prolog;
        const rows = await table.searchClauses(id, query, {
            limit,
        });

        const clauses = rows.map((row) => {
            let description = "";
            let rationale = "";
            try {
                const meta = JSON.parse(row.metadata ?? "{}") as {
                    description?: unknown;
                    rationale?: unknown;
                };
                description =
                    typeof meta.description === "string"
                        ? meta.description
                        : "";
                rationale =
                    typeof meta.rationale === "string"
                        ? meta.rationale
                        : "";
            } catch {
                // metadata 非法 JSON：保留空字符串（不阻塞返回）
            }

            const kind: "fact" | "rule" =
                row.kind === "rule" ? "rule" : "fact";

            return {
                head: row.head,
                kind,
                ...(row.body ? { body: row.body } : {}),
                ...(description ? { description } : {}),
                ...(rationale ? { rationale } : {}),
                ...(typeof row.rerankScore === "number"
                    ? { score: row.rerankScore }
                    : {}),
            };
        });

        return { clauses };
    },
};
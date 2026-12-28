// packages/main/src/libs/tooldb/tools/prolog/retract.ts
import { acquireProject } from "$libs/project/acquire.js";
import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { normalizeClausePart } from "$libs/prolog/clauses.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    instanceId: z.string().default("default").describe(
        "Prolog 实例 id；缺省 'default'。",
    ),
    heads: z.array(z.string().min(1)).min(1).describe(
        "要删除的 head 列表；精确匹配（规范化后），不含末尾句点。" +
        "写法应与提交时保持一致。",
    ),
});

const outputSchema = z.object({
    removed: z.array(z.string()).describe("成功删除的 head。"),
    missing: z.array(z.string()).describe(
        "未在知识库中命中的 head（非错误，供 LLM 核对）。",
    ),
});

export const prologRetractTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "prolog_retract",
    description:
        "按 head 精确删除 clause（事实或规则）。" +
        "\n- 只删匹配 head 的条目，其它 clause 不受影响。" +
        "\n- 未命中的 head 记入 missing 并跳过（不报错）。" +
        "\n- 批量提交多条 head 只做一次推理库重建。" +
        "\n- 删除规则会改变推理行为；确认无其它规则依赖先。",
    inputSchema,
    outputSchema,
    execute: async ({ instanceId, heads }) => {
        const prj = acquireProject();
        const prjDB = PrjDB.ensure(prj);

        // instanceId 归一：本工具的"存在性预检"直读 SQLite（元数据表按
        // instanceId 精确匹配）。不归一的话，LLM 传 "" 会查出空集 → 全部
        // 落入 missing 并**提前返回**（连 ensureSwipl 都不调），表现为
        // "删不掉、也不报错"；而同样传 "" 的 prolog_assert 实际写在
        // 'default' 里。
        const id = instanceId.trim() || "default";

        // on demand：确保项目 db 已打开（同 prolog_fetch 的理由）。
        // 走 `ensureOpen` 后，即使第一次触达 PrjDB 也按 create on demand
        // 建库、迁移，然后返回"全量 missing"而不是 precondition 错误。
        await prjDB.ensureOpen();

        // 先做存在性检查：区分「未命中」（静默跳过）与「其它错误」（冒泡）。
        // 全量未命中时不触发 ensureSwipl —— 避免无意义地启动 worker。
        //
        // 注意：`existing` 用的是 prjDB 直接读 SQLite（真相源），比
        // instance.clauses 更权威；但两者在正常写入路径下应一致。
        const existing = new Set(
            prjDB.listPrologClauses(id).map((r) => r.head),
        );

        const targets: string[] = [];
        const missing: string[] = [];
        for (const raw of heads) {
            const key = normalizeClausePart(raw);
            if (!key || !existing.has(key)) {
                missing.push(raw);
                continue;
            }
            targets.push(key);
        }

        if (targets.length === 0) {
            return { removed: [], missing };
        }

        const instance = await appLife.swipl.ensureSwipl(prj.path, id);

        // 一次批量删除：1 次 worker rebuild + 1 次 main.pl 写盘。
        //
        // 相比逐条 `retractClause` 的两处改进：
        //   1) 性能：N 条 head 从 N 次 flush 降为 1 次；
        //   2) 修 bug：`heads` 里出现重复 key 时，逐条实现在第二次
        //      `retractClause` 会因 `this.clauses.has(key) === false`
        //      抛「未在 clause 池找到」—— `retractMany` 内部会去重。
        //
        // removed 是 `retractMany` 实际删除的 head（已 normalize + 去重）；
        // 它与传入 `targets` 之间可能少（重复项被折叠 / instance 池中
        // 理论不一致），不影响 `missing` 的语义（`missing` 是"DB 里没有"
        // 这个更早阶段的判定）。
        const removed = await instance.retractMany(targets);

        return { removed, missing };
    },
};
// packages/main/src/libs/tooldb/tools/prolog/assert.ts
import { acquireProject } from "$libs/project/acquire.js";
import type { PrologClause, PrologClauseKind } from "$libs/prolog/types.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const clauseSchema = z.object({
    head: z.string().min(1).describe(
        "clause 头部，不含末尾句点，不得含 ':-'。例：'parent(alice, bob)'、'ancestor(X, Y)'。",
    ),
    kind: z.enum(["fact", "rule"]).describe(
        "fact=事实（必无 body）；rule=规则（必带 body）。",
    ),
    body: z.string().optional().describe(
        "规则体。kind='rule' 必须提供；kind='fact' 必须省略。",
    ),
    description: z.string().optional().describe(
        "自然语言定义：这条东西语义上的含义。",
    ),
    rationale: z.string().optional().describe(
        "写入时的推理背景（为什么这么写）；便于后续追溯与调整。",
    ),
    meta: z.record(z.string(), z.unknown()).optional().describe(
        "上层自由元信息；不参与 prolog 语义。",
    ),
});

const inputSchema = z.object({
    instanceId: z.string().default("default").describe(
        "Prolog 实例 id；缺省 'default'。",
    ),
    clauses: z.array(clauseSchema).min(1).describe(
        "要提交的 clause 数组。支持混合 fact / rule。",
    ),
    onExisting: z.enum(["reject", "skip", "replace"])
        .default("reject")
        .describe(
            "head 已存在时的策略：" +
            "reject=拒绝并排入 rejected（默认，推荐）；" +
            "skip=跳过（幂等重放）；" +
            "replace=覆盖（用于全量重写）。",
        ),
});

const rejectedSchema = z.object({
    head: z.string(),
    reason: z.enum(["exists"]),
    clause: clauseSchema,
});

const validationIssueSchema = z.object({
    severity: z.enum(["error", "warning"]),
    message: z.string(),
    head: z.string().optional(),
    source: z.string().optional(),
});

const outputSchema = z.object({
    accepted: z.array(clauseSchema).describe(
        "成功写入的 clause（剔除被拒绝/跳过项）。validation.ok=false 时恒为空（整体回滚）。",
    ),
    rejected: z.array(rejectedSchema).describe(
        "因 head 已存在被拒的 clause（仅 onExisting='reject' 时非空）。",
    ),
    validation: z.object({
        ok: z.boolean(),
        issues: z.array(validationIssueSchema),
    }).describe(
        "对整个知识库的自动验证报告。ok=false 表示存在阻断级 error（触发整体回滚）；" +
        "severity='error' 阻断，'warning' 仅提示（不阻断）。",
    ),
});

export const prologAssertTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "prolog_assert",
    description:
        "提交事实/规则（写接口）。原子提交：先在候选状态（已有 clause + 本次提交）做语法/语义校验，" +
        "仅当 validation.ok=true 时落盘；否则整体回滚（accepted 返回空），按 issues 修正后重提交即可。" +
        "\n\n要点：" +
        "\n- 推荐从目标反推：先提交目标 fact，再补齐支撑。" +
        "\n- 一切都是事实；只有你认可的推导/约束才写成 rule。" +
        "\n- head 不得含 ':-'；rule 必须带 body；fact 不得带 body。" +
        "\n- head 已存在：默认 reject；幂等多次提交用 skip；全量重写用 replace。" +
        "\n- validation.issues 会给出结构化 error/warning；error 会阻断（触发回滚）。",
    inputSchema,
    outputSchema,
    execute: async ({ instanceId, clauses, onExisting }) => {
        const prj = acquireProject();

        // instanceId 归一：与 SwiplManager.ensureSwipl 内部口径
        // （`instanceId?.trim() || 'default'`）保持一致，**并且**与
        // prolog_fetch / prolog_retract / prolog_search 对齐 —— 那三个
        // 工具是直读 PrjDB / LanceDB，没有 manager 的 trim 兜底。
        //
        // 不归一会出现"写读不一致"：LLM 传 "" 时本工具会写到 'default'
        // （manager 归一），而 fetch 用 "" 去查会返回空、retract 会全报
        // missing。zod 的 `.default('default')` 只在 undefined 生效，
        // 挡不住 "" / 纯空白。
        const id = instanceId.trim() || "default";

        const instance = await appLife.swipl.ensureSwipl(prj.path, id);

        const prologClauses: PrologClause[] = clauses.map((c) => ({
            head: c.head,
            kind: c.kind as PrologClauseKind,
            ...(c.body !== undefined ? { body: c.body } : {}),
            ...(c.description !== undefined
                ? { description: c.description }
                : {}),
            ...(c.rationale !== undefined
                ? { rationale: c.rationale }
                : {}),
            ...(c.meta !== undefined ? { meta: c.meta } : {}),
        }));

        const result = await instance.assertClauses(prologClauses, {
            onExisting,
            runValidation: true,
        });

        const toOutClause = (c: PrologClause) => ({
            head: c.head,
            kind: c.kind as "fact" | "rule",
            ...(c.body !== undefined ? { body: c.body } : {}),
            ...(c.description !== undefined
                ? { description: c.description }
                : {}),
            ...(c.rationale !== undefined
                ? { rationale: c.rationale }
                : {}),
            ...(c.meta !== undefined ? { meta: c.meta } : {}),
        });

        return {
            accepted: result.accepted.map(toOutClause),
            rejected: result.rejected.map((r) => ({
                head: r.head,
                reason: r.reason as "exists",
                clause: toOutClause(r.clause),
            })),
            validation: {
                ok: result.validation.ok,
                issues: result.validation.issues.map((i) => ({
                    severity: i.severity as "error" | "warning",
                    message: i.message,
                    ...(i.head !== undefined ? { head: i.head } : {}),
                    ...(i.source !== undefined
                        ? { source: i.source }
                        : {}),
                })),
            },
        };
    },
};
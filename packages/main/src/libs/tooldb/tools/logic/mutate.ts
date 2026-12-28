// packages/main/src/libs/tooldb/tools/logic/mutate.ts
import { acquireProject } from "$libs/project/acquire.js";
import { resolvePrologFileInsideBasePath } from "$libs/prolog/paths.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const fileField = z.string().optional().describe(
    "相对项目根的 .pl 文件路径；缺省 <meta>/prolog/main.pl。" +
    "⚠️ 文件路径即实例身份：file:'main.pl' 解析为 <项目根>/main.pl，" +
    "与缺省路径是两个互不可见的独立实例。" +
    "必须与 prolog_query 使用完全相同的 file 参数（含缺省情形），" +
    "动态子句才对该实例的查询生效。" +
    "文件含语法错误时显式报错，不会静默跳过错误子句。",
);

// ----------------------------------------------------------------------------
// prolog_assert
// ----------------------------------------------------------------------------

const assertInputSchema = z.object({
    file: fileField,
    clauses: z.array(z.string().min(1)).min(1).max(256).describe(
        "要临时添加的子句列表（事实或规则），如 'parent(alice, bob).'、" +
        "'grandparent(X, Z) :- parent(X, Y), parent(Y, Z).'；末尾句点可有可无。" +
        "不允许顶层指令（':- directive'）。",
    ),
});

const assertOutputSchema = z.object({
    asserted: z.number().int().nonnegative().describe("成功 assertz 的子句数。"),
});

export const prologAssertTool: ToolDefinition<
    z.infer<typeof assertInputSchema>,
    z.infer<typeof assertOutputSchema>
> = {
    name: "prolog_assert",
    description:
        "向知识库动态 assertz 子句（会话级临时层，叠加在 .pl 文件内容之上），" +
        "用于不重载文件的增量测试。" +
        "\n- file 与 prolog_query 指向同一文件即共享同一实例。" +
        "\n- 文件重载（内容变化或 forceReload）或实例销毁后，这些子句全部消失；" +
        "要长期保留请直接写入 .pl 文件。" +
        "\n- 不能 assert 文件层已静态定义的谓词（报 " +
        "permission_error(modify, static_procedure)）：要扩展该谓词请直接编辑 .pl 文件；" +
        "确需在会话层 assert，请先在文件中为它声明 :- dynamic 谓词名/元数。" +
        "\n- 逐条 assertz：某条子句非法即报错（错误信息含该子句原文与 " +
        "Prolog 错误项，如 syntax_error/type_error/instantiation_error），" +
        "此前已成功的子句保留，后续子句不再执行。" +
        "\n- 要验证写入结果，后续 prolog_query 必须使用同一个 file 参数。",
    inputSchema: assertInputSchema,
    outputSchema: assertOutputSchema,
    execute: async ({ file, clauses }) => {
        const prj = acquireProject();
        const filePath = resolvePrologFileInsideBasePath(prj.path, file);
        // 传入项目根：worker 侧 NODEFS 挂载后，文件内的相对加载才可用。
        const instance = await appLife.swipl.ensureSwipl(filePath, prj.path);
        const asserted = await instance.assertClauses(clauses);
        return { asserted };
    },
};

// ----------------------------------------------------------------------------
// prolog_retract
// ----------------------------------------------------------------------------

const retractInputSchema = z.object({
    file: fileField,
    targets: z.array(z.string().min(1)).min(1).max(256).describe(
        "要删除的子句模式列表，模式中的变量是通配符，如 'parent(alice, X)'、" +
        "'parent(_, _)'（删除 parent/2 的全部动态子句，事实与规则都算）。",
    ),
});

const retractOutputSchema = z.object({
    retracted: z.number().int().nonnegative().describe("实际删除的子句总数。"),
});

export const prologRetractTool: ToolDefinition<
    z.infer<typeof retractInputSchema>,
    z.infer<typeof retractOutputSchema>
> = {
    name: "prolog_retract",
    description:
        "从会话动态层 retract 删除匹配的子句（模式中的变量=通配符），" +
        "与 prolog_assert 配对使用。" +
        "\n- 只作用于动态层：删除文件加载的静态子句会报 permission_error——" +
        "请直接编辑 .pl 文件（否则下次文件同步它们会\"复活\"）。" +
        "\n- 只写头时同时匹配该头的事实与规则（body 通配）；" +
        "要精确匹配某条规则，写成完整的 '头 :- 体'。" +
        "\n- 逐条处理（非原子）：某条失败时，此前已删除的子句保留。" +
        "\n- 目标不存在视为成功（no-op）；返回实际删除条数。" +
        "\n- file 必须与 prolog_assert / prolog_query 完全一致，" +
        "否则操作的是另一个实例（返回 0 通常是这个原因）。",
    inputSchema: retractInputSchema,
    outputSchema: retractOutputSchema,
    execute: async ({ file, targets }) => {
        const prj = acquireProject();
        const filePath = resolvePrologFileInsideBasePath(prj.path, file);
        // 传入项目根：worker 侧 NODEFS 挂载后，文件内的相对加载才可用。
        const instance = await appLife.swipl.ensureSwipl(filePath, prj.path);
        const retracted = await instance.retractClauses(targets);
        return { retracted };
    },
};
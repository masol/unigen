// packages/main/src/libs/tooldb/tools/logic/query.ts
import { acquireProject } from "$libs/project/acquire.js";
import { resolvePrologFileInsideBasePath } from "$libs/prolog/paths.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    file: z.string().optional().describe(
        "相对项目根的 .pl 主文件路径；缺省为 <meta>/prolog/main.pl。" +
        "文件路径即实例身份：省略不等于写 'main.pl'。" +
        "读写同一份知识的所有调用必须使用完全相同的 file。",
    ),
    query: z.string().trim().min(1).describe(
        "Prolog goal，如 'ancestor(X, Y)'。" +
        "变量首字母大写，或使用 '_'/'_Name'；末尾句点可选。",
    ),
    maxSolutions: z.number().int().positive().max(256)
        .default(16)
        .describe(
            "最多返回的解数；达到上限时 truncated=true。默认 16，最大 256。",
        ),
    once: z.boolean().default(false).describe(
        "只取首个解后停止（once/1 语义）；为 true 时 truncated 恒为 false。",
    ),
    forceReload: z.boolean().default(false).describe(
        "查询前强制重新加载主文件；会清空会话级临时子句。" +
        "文件内容变化通常会自动重载，非必要不设置。",
    ),
});

const outputSchema = z.object({
    solutions: z.array(z.object({
        bindings: z.record(z.string(), z.string()),
    })).describe(
        "命中的解；bindings 为 变量名→值 的字符串映射。" +
        "无变量的 ground goal 成立时，返回一条 bindings={} 的解。",
    ),
    truncated: z.boolean().describe(
        "是否因 maxSolutions 截断（仍有更多解）。",
    ),
});

export const prologQueryTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "prolog_query",
    description: `用 SWI-Prolog 对文件型知识库执行 goal。file 指定的 .pl 主文件（缺省 <meta>/prolog/main.pl，路径相对项目根）是真相源，每次查询前自动同步磁盘内容；长期知识写入文件。文件路径即实例身份，读写同一知识须使用相同 file。

装载规则：
- 主文件中静态写死的 consult/reconsult/ensure_loaded/use_module/:- [File] 会递归预装其引用文件；引用路径相对主文件目录，且必须在主文件目录树内。查询期这些指令被中和，不重复装载。
- library(...) 是 SWI 内置库，不参与项目预装，照常生效。
- 同一谓词在多个被预装文件中都有定义时，后装载的文件会覆盖先前的定义（SWI 的交叉重定义语义，不是子句合并，只保留一份）——请把同一谓词的子句集中在一个 .pl 文件里。
- 动态/含变量装载（如 consult(X)）、include/1、以及越界引用（绝对路径或 .. 逃出主文件目录）都不支持自动预装，会显式报错；此类知识请直接写入文件。
- 引用目标缺失，或同 basename 不同路径冲突时，显式报错。
- 可在 query 中用 use_module(library(...)) 装载 clpfd/clpb/clpq/clpr（clpbnr 不可用）。库运算符（#=、ins、=:= 等）在库装载后才定义，而 query 整体一次解析，因此“装载库 + 使用运算符”须拆成两次调用。库装载在会话内持久，重载知识不清除；换 file 即换实例，需重新装载。

沙箱与临时子句：
- wasm 沙箱无法访问宿主文件系统；知识只能经 file 参数或文件内静态装载引用进入。
- 会话级临时子句由 prolog_assert/prolog_retract 维护；重载（文件变化或 forceReload=true）后消失。

返回与错误：
- 无解返回 solutions=[]；goal 语法错误、运行异常或 .pl 语法错误时工具报错，不伪装成空解。`,
    inputSchema,
    outputSchema,
    execute: async ({ file, query, maxSolutions, once, forceReload }) => {
        const prj = acquireProject();
        const filePath = resolvePrologFileInsideBasePath(prj.path, file);
        const instance = await appLife.swipl.ensureSwipl(filePath, prj.path);
        const result = await instance.query(query, {
            maxSolutions,
            once,
            forceReload,
        });
        return {
            solutions: result.solutions.map((s) => ({
                bindings: { ...s.bindings },
            })),
            truncated: result.truncated,
        };
    },
};
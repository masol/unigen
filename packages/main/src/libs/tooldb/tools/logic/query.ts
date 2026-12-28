// packages/main/src/libs/tooldb/tools/logic/query.ts
import { acquireProject } from "$libs/project/acquire.js";
import { resolvePrologFileInsideBasePath } from "$libs/prolog/paths.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    file: z.string().optional().describe(
        "相对项目根的 .pl 文件路径；缺省 <meta>/prolog/main.pl。" +
        "⚠️ 文件路径即实例身份：省略与写 'main.pl' 不是同一实例。" +
        "要读写同一份知识，所有调用必须使用完全相同的 file 参数" +
        "（要么都省略，要么都写同一路径）。" +
        "每个文件对应一个独立 Prolog 实例；文件是知识的真相源，" +
        "每次操作前自动同步其最新内容。" +
        "文件含语法错误时显式报错，不会静默跳过错误子句。",
    ),
    query: z.string().trim().min(1).describe(
        "Prolog goal，如 'ancestor(X, Y)'。变量首字母大写（或 _）；" +
        "带不带末尾句点都可以。支持标准 SWI-Prolog goal 语法（合取 / 内置谓词等）。",
    ),
    maxSolutions: z.number().int().positive().max(256)
        .default(16)
        .describe("最多返回多少解；超过上限时 truncated=true。"),
    once: z.boolean().default(false).describe(
        "只取首个解后停止（对应 Prolog once/1 语义）；此时 truncated 恒为 false。",
    ),
    forceReload: z.boolean().default(false).describe(
        "查询前强制重新加载 .pl 文件（默认 false），会清空会话级临时子句；" +
        "文件内容变化本来就会自动重载，平时无需设置。",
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
        "\n- 知识源是 LLM 维护的 .pl 文件（缺省 <meta>/prolog/main.pl，" +
        "可用 file 指定项目内其它 .pl 文件）：每次查询前自动同步最新内容，" +
        "长期知识直接编辑文件即可（可写注释）。" +
        "\n- 引擎为 wasm 沙箱，访问不到宿主文件系统：consult/exists_file/open " +
        "等解析不到项目文件，不要用它们跨文件组织知识；知识只能经 file 参数进入。" +
        "\n- 会话级临时子句用 prolog_assert / prolog_retract 增删；" +
        "文件重载（内容变化或 forceReload=true）后消失。" +
        "\n- 无解 → solutions=[]（goal 不成立）；goal 语法错误、运行异常、" +
        "或 .pl 文件含语法错误 → 工具报错，不伪装成空解。" +
        "\n- maxSolutions 限制解数，truncated=true 表示还有更多；once=true 只取首个解。" +
        "\n- file 参数即实例身份：混用会导致 assert 的内容查询不到。",
    inputSchema,
    outputSchema,
    execute: async ({ file, query, maxSolutions, once, forceReload }) => {
        const prj = acquireProject();

        // file 归一：解析成项目内绝对路径，作为实例身份。
        const filePath = resolvePrologFileInsideBasePath(prj.path, file);

        // 传入项目根：worker 侧 NODEFS 挂载后，文件内的相对加载才可用。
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
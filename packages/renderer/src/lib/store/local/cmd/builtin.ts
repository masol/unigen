import type { ChatCommandBase as ChatCommand } from "@app/main/types";

/**
 * 命令来源。
 *
 * 合并优先级：project ≻ global ≻ builtin。
 * 同名 id 时按此优先级保留。
 */
export type CommandOrigin = "project" | "global" | "builtin";

/**
 * 外援（全局命令）的种类。
 *
 * - `"builtin"`：由主进程在全局作用域提供、`userCmd !== true` 的内置外援；
 * - `"user"`：`userCmd === true`，用户通过本地安装上传的全局外援。
 *
 * 注意：此处 `"builtin"` 与 `CommandOrigin` 中 `"builtin"`（内建硬编码命令
 * `BUILTIN_COMMANDS`）并非同一概念——前者由主进程返回、有物理目录、可卸载；
 * 后者仅存在于渲染端内置常量中，外援界面完全忽略之。
 *
 * 字面值与 `project-type/ScopeFilter` 保持完全一致（`"builtin" | "user"`），
 * 便于两个页面共享同一套 UI 心智模型。
 */
export type GlobalCommandKind = "builtin" | "user";

/**
 * 内部存储用的命令记录。
 *
 * 不对外导出；对外 `commands` 仍保持 `ChatCommand[]` 类型以维持兼容。
 * 但运行时对象会带有 `origin` 字段，`filter` 内部依赖它做来源过滤。
 */
export type SourcedCommand = ChatCommand & { readonly origin: CommandOrigin };


export const BUILTIN_COMMANDS: readonly SourcedCommand[] = [
    {
        origin: "builtin",
        id: "导出项目模板",
        label: "/export",
        dev: true,
        userCmd: false,
        desc: `将办事流程导出为项目模板，支持如下参数:

--dir=<路径>    指定源目录（缺省为 meta）。目录内容将作为 pac/ 打包。
-a              快捷参数，等价于 --dir=agent-system，用于导出agent制作器创建的项目模板。
--type=<名称>   指定包名（缺省优先取 entry.json 的 id，否则回落 UUID）。
--target=<路径> 指定输出 zip 文件或目录（缺省为项目根目录下 project_type.zip）。
--entry         导出入口设置信息（entry_ 前缀）。
--res           导出资源（_ 前缀）。
--cap           导出能力。
--metag         导出元术语。

注意：默认不附带任何 存储 内容；--entry / --res / --cap / --metag 需显式开启以追加导出。`,
    },
    {
        origin: "builtin",
        id: "plan",
        label: "/plan",
        dev: true,
        userCmd: false,
        desc: `给出输入/输出(如从剧本生成视频)，规划工作流。支持如下参数：
--cap: 指定根能力，而不是当前项目模板。new或uuid,new表示新建。
--rounds: 最大轮次，默认6.
--expand-depth: 最大展开的层级，默认6.
--detail-levels: 当模型规划失败时，会在减少节点数量后重试，这里指示分几次减少，5次意味着每次压缩20%数量的节点。
--think-depth: 当前节点终止条件是无人类明确定工作流，本参数打开随后模拟人类思维树的层级，默认0不开启。
--no-codegen: 规划完毕即退出，不执行代码生成。可设置为true或on,默认off。
`,
    },
    {
        origin: "builtin",
        id: "aigc",
        label: "/aigc",
        userCmd: false,
        dev: true,
        desc: `执行指定的AGIC,测试并验证当前配置:
--type: text|image|video|tts|asr|bgm|mt
--size: 1024x1024  指定生成图像尺寸  480p 指定生成视频尺寸。
--duration: 1 指定生成视频/音频时长，单位秒。
`,
    },
    {
        origin: "builtin",
        id: "run",
        label: "/run",
        userCmd: false,
        dev: true,
        desc: `执行指定ID的capa，默认直接执行当前任务的入口：
--plan: 执行规划结果.
--cap: 执行指定的能力.
`,
    },
    {
        origin: "builtin",
        id: "prism",
        userCmd: false,
        dev: true,
        label: "/prism",
        desc: `使用prism方法回答你的问题--无上下文，支持如下参数：
--facets: 最大视角数，默认5.
--rounds: 最大轮次，默认2.
--kind:   日志中的名称。
`,
    },
    {
        origin: "builtin",
        id: "preprism",
        userCmd: false,
        dev: true,
        label: "/preprism",
        desc: `使用preprism方法回答你的问题--无上下文，支持如下参数：
--facets: 最大维度数，默认5.
--kind:   日志中的名称。`,
    },
    {
        origin: "builtin",
        id: "clear",
        userCmd: false,
        dev: true,
        label: "/clear",
        desc: "清空当前对话记录",
    },
    {
        origin: "builtin",
        id: "kv",
        userCmd: false,
        dev: true,
        label: "/kv",
        desc: `维护项目术语表，支持如下参数:
--rm pattern: 删除pattern通配符的全部key.
--ls pattern: 列出pattern通配符的全部key.
`,
    },
] as const;
// packages/renderer/src/lib/store/local/commands.store.svelte.ts
import { configStore } from "$lib/store/config.svelte";
import { safeApi } from "$lib/utils/api";
import { hooks } from "$lib/utils/hook";
import type { ChatCommandBase as ChatCommand } from "@app/main/types";
import { default as log } from "electron-log/renderer";

const BUILTIN_COMMANDS: ChatCommand[] = [
    {
        id: '导出项目模板',
        label: '/export',
        dev: true,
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
        id: "plan",
        label: "/plan",
        dev: true,
        desc: `给出输入/输出(如从剧本生成视频)，规划工作流。支持如下参数：
--cap: 指定根能力，而不是当前项目模板。new或uuid,new表示新建。
--rounds: 最大轮次，默认6.
--expand-depth: 最大展开的层级，默认6.
--detail-levels: 当模型规划失败时，会在减少节点数量后重试，这里指示分几次减少，5次意味着每次压缩20%数量的节点。
--think-depth: 当前节点终止条件是无人类明确定工作流，本参数打开随后模拟人类思维树的层级，默认0不开启。
--no-codegen: 规划完毕即退出，不执行代码生成。可设置为true或on,默认off。
` },
    {
        id: "aigc",
        label: "/aigc",
        dev: true,
        desc: `执行指定的AGIC,测试并验证当前配置:
--type: text|image|video|tts|asr|bgm|mt
--size: 1024x1024  指定生成图像尺寸  480p 指定生成视频尺寸。
--duration: 1 指定生成视频/音频时长，单位秒。
` },
    {
        id: "run",
        label: "/run",
        dev: true,
        desc: `执行指定ID的capa，默认直接执行当前任务的入口：
--plan: 执行规划结果.
--cap: 执行指定的能力.
` },
    {
        id: "prism",
        dev: true,
        label: "/prism",
        desc: `使用prism方法回答你的问题--无上下文，支持如下参数：
--facets: 最大视角数，默认5.
--rounds: 最大轮次，默认2.
--kind:   日志中的名称。
` },
    {
        id: "preprism",
        dev: true,
        label: "/preprism",
        desc: `使用preprism方法回答你的问题--无上下文，支持如下参数：
--facets: 最大维度数，默认5.
--kind:   日志中的名称。`},
    {
        id: "clear",
        dev: true, label: "/clear", desc: "清空当前对话记录"
    },
    {
        id: "kv", dev: true, label: "/kv", desc: `维护项目术语表，支持如下参数:
--rm pattern: 删除pattern通配符的全部key.
--ls pattern: 列出pattern通配符的全部key.
` },
];

/** 根据输入的查询词过滤命令（去掉开头的 "/"） */
export function filterCommands(
    query: string,
    source: ChatCommand[] = [],
): ChatCommand[] {
    const q = query.replace(/^\//, "").toLowerCase().trim();
    if (!q) return source;
    return source.filter(
        (c) =>
            c.label.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q),
    );
}

class CommandsStore {
    /** 全局/系统级命令（来自 API `scope: 'global'`） */
    #globalCommands = $state<ChatCommand[]>([]);
    /** 项目级命令（来自 API `scope: 'project'`） */
    #projectCommands = $state<ChatCommand[]>([]);
    #isLoading = $state(false);
    #error = $state<string | null>(null);

    constructor() {
        log.info("[CommandsStore] initialized");

        hooks.hook("project:loaded", async () => {
            await this.reload();
        });
    }

    get isLoading() { return this.#isLoading; }
    get error() { return this.#error; }

    /**
     * 当前可用命令（用于 UI 展示与过滤）。
     * 顺序：项目级 ≻ 全局 ≻ 内置。
     * 非 DevUI 模式下会过滤掉所有 `dev: true` 的命令。
     */
    readonly commands = $derived.by((): ChatCommand[] => this.getAvailableCommands());

    readonly hasCommands = $derived(this.commands.length > 0);

    private getAvailableCommands(): ChatCommand[] {
        const all: ChatCommand[] = [
            ...this.#projectCommands,
            ...this.#globalCommands,
            ...BUILTIN_COMMANDS,
        ];
        return configStore.showDevUI ? all : all.filter((c) => !c.dev);
    }

    /**
     * 初始化：拉取系统/全局命令。
     *
     * 由应用启动时调用一次；幂等（重复调用仅刷新全局命令，不清空项目级命令）。
     * 若全局命令拉取失败，只清空全局命令并记录错误，不影响其它状态。
     */
    async init(): Promise<void> {
        try {
            const res = await safeApi().agent.getCmds({ scope: "global" });
            this.#globalCommands = res.items;
            log.info(
                `[CommandsStore] loaded ${res.items.length} global commands`,
            );
        } catch (err) {
            this.#globalCommands = [];
            log.error("[CommandsStore] init() failed", err);
        }
    }

    /**
     * 加载/刷新项目级命令。
     *
     * 先清空上一项目的命令，避免切换/拉取失败时残留；
     * 再向主进程请求最新项目级命令，失败不抛出（转存到 #error）。
     */
    private async reload(): Promise<void> {
        // 清空上一项目残留
        this.#projectCommands = [];
        this.#isLoading = true;
        this.#error = null;

        try {
            const res = await safeApi().agent.getCmds({ scope: "project" });
            this.#projectCommands = res.items;
            log.info(
                `[CommandsStore] loaded ${res.items.length} project commands`,
            );
        } catch (err) {
            this.#projectCommands = [];
            this.#error = err instanceof Error ? err.message : String(err);
            log.error("[CommandsStore] reload() failed", err);
        } finally {
            this.#isLoading = false;
        }
    }
}

const KEY = Symbol.for("unigen.renderer.commandsStore");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const commandsStore: CommandsStore = ((globalThis as any)[KEY] ??=
    new CommandsStore());
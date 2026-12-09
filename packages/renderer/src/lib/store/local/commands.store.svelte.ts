// packages/renderer/src/lib/store/local/commands.store.svelte.ts
import { configStore } from "$lib/store/config.svelte";
import { safeApi } from "$lib/utils/api";
import { FeatureNotSupportedError } from "$lib/utils/errors";
import { PinyinFuseSearch } from "$lib/utils/fuse";
import { hooks } from "$lib/utils/hook";
import type { ChatCommandBase as ChatCommand, GetCmdsOutput } from "@app/main/types";
import Logger from "electron-log/renderer";
import { BUILTIN_COMMANDS, type CommandOrigin, type SourcedCommand } from "./cmd/builtin";


function withOrigin(
    command: ChatCommand,
    origin: CommandOrigin,
): SourcedCommand {
    return { ...command, origin };
}

/**
 * 将 filter 的第二个参数归一化为 Set。
 *
 * - `undefined`：不过滤来源，返回 null。
 * - 单个来源：包装为单元素集合。
 * - 空数组：空集合，表示不包含任何来源，最终结果为空。
 */
function normalizeOrigins(
    origins?: CommandOrigin | readonly CommandOrigin[],
): ReadonlySet<CommandOrigin> | null {
    if (origins === undefined) return null;

    const values = typeof origins === "string" ? [origins] : origins;
    return new Set(values);
}

class CommandsStore {
    /** 全局/系统级命令（来自 API `scope: 'global'`） */
    #globalCommands = $state<SourcedCommand[]>([]);
    /** 项目级命令（来自 API `scope: 'project'`） */
    #projectCommands = $state<SourcedCommand[]>([]);
    #isLoading = $state(false);
    #error = $state<string | null>(null);

    /** 用于避免并发 reload 时旧请求覆盖新结果。 */
    #reloadToken = 0;

    /**
     * 当前可用命令的内部记录（带 origin）。
     *
     * 合并优先级：项目级 ≻ 全局 ≻ 内置；同名 id 时按此优先级保留（符合 API 中
     * “项目覆盖全局”的约定），并保持出现顺序为 project → global → builtin。
     * 非 DevUI 模式下会先过滤掉各来源中 `dev: true` 的命令，再参与合并覆盖。
     */
    #availableCommands = $derived.by((): SourcedCommand[] => {
        const showDev = configStore.showDevUI;
        const pick = (list: readonly SourcedCommand[]) =>
            showDev ? list : list.filter((c) => !c.dev);

        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const merged = new Map<string, SourcedCommand>();

        for (const cmd of pick(this.#projectCommands)) {
            merged.set(cmd.id, cmd);
        }

        for (const cmd of pick(this.#globalCommands)) {
            if (!merged.has(cmd.id)) merged.set(cmd.id, cmd);
        }

        for (const cmd of pick(BUILTIN_COMMANDS)) {
            if (!merged.has(cmd.id)) merged.set(cmd.id, cmd);
        }

        return [...merged.values()];
    });

    /**
     * 当前可用命令（用于 UI 展示与过滤）。
     *
     * 对外保持 `ChatCommand[]` 类型，避免破坏现有调用方。
     * 运行时对象由 `#availableCommands` 产出，实际带有 `origin` 字段。
     */
    readonly commands = $derived.by(
        (): ChatCommand[] => this.#availableCommands,
    );

    readonly hasCommands = $derived(this.commands.length > 0);

    /**
     * 命令搜索索引（基于 PinyinFuseSearch）。
     *
     * 依赖 `#availableCommands`，命令列表变化时自动重建。
     * 索引文本同时包含命令名称/id、label 与 desc；PinyinFuseSearch 会在此基础上
     * 额外生成全拼与拼音首字母索引。
     * 使用数组下标作为 Fuse 的 id，避免命令 id 重复带来的映射歧义。
     */
    #searcher = $derived.by(() => {
        const commands = this.#availableCommands;

        return new PinyinFuseSearch(
            commands.map((cmd, index) => ({
                id: index,
                text: `${cmd.id} ${cmd.label} ${cmd.desc}`,
            })),
        );
    });

    constructor() {
        Logger.info("[CommandsStore] initialized");

        hooks.hook("project:loaded", async () => {
            await this.reload();
        });
    }

    get isLoading() {
        return this.#isLoading;
    }

    get error() {
        return this.#error;
    }

    /**
     * 使用 Fuse 索引过滤命令。
     *
     * - 空查询时：返回全部可用命令，若指定 origins 则只返回对应来源。
     * - 非空查询时：按相关度排序返回匹配项，再按 origins 过滤来源。
     * - origins 不传：不过滤来源，与当前语义相同。
     * - origins 传单个来源或来源数组：只保留合并后 origin 属于该集合的命令。
     * - origins 传空数组：不包含任何来源，返回空数组。
     *
     * 注意：来源过滤发生在合并覆盖之后。因此 `filter("", "global")` 只返回
     * 当前合并结果中 origin 为 global 的命令；若某个 global 命令已被同名 project
     * 命令覆盖，则它不会出现在结果中。
     *
     * 内部读取 `$derived` 状态，在 Svelte 响应式上下文（模板表达式或 `$derived`）中
     * 调用时会自动追踪依赖，命令加载/切换或查询词变化时结果自动更新。
     *
     * @param query - 搜索关键词
     * @param origins - 可选的来源过滤条件；不传表示全部来源
     * @returns 匹配的命令数组
     */
    filter(
        query: string,
        origins?: CommandOrigin | readonly CommandOrigin[],
    ): ChatCommand[] {
        const commands = this.#availableCommands;
        const allowedOrigins = normalizeOrigins(origins);
        const q = query.trim();

        if (!q) {
            return allowedOrigins === null
                ? commands
                : commands.filter((cmd) => allowedOrigins.has(cmd.origin));
        }

        const indices = this.#searcher.search(q);

        return indices
            .map((index) => commands[index as number])
            .filter((cmd): cmd is SourcedCommand => {
                if (cmd === undefined) return false;
                return (
                    allowedOrigins === null ||
                    allowedOrigins.has(cmd.origin)
                );
            });
    }

    /**
     * 初始化：拉取系统/全局命令。
     *
     * 由应用启动时调用一次；幂等（重复调用仅刷新全局命令，不清空项目级命令）。
     * 若全局命令拉取失败，只清空全局命令并记录错误，不影响其它状态。
     */
    async init(): Promise<void> {
        try {
            const res: GetCmdsOutput = await safeApi().agent.getCmds({ scope: "global" });

            this.#globalCommands = res.items.map((cmd) =>
                withOrigin(cmd, "global"),
            );

            Logger.info(
                `[CommandsStore] loaded ${res.items.length} global commands`,
            );
        } catch (err) {
            this.#globalCommands = [];
            Logger.error("[CommandsStore] init() failed", err);
        }
    }

    /**
     * 公开刷新入口：重新加载全局 + 项目级命令。
     *
     * 供 UI 的「刷新」按钮与安装完成后的回读场景使用；与私有 `reload` 分离，
     * 便于后续在此挂钩“命令目录扫描”等扩展逻辑。
     */
    async refresh(): Promise<void> {
        await this.init();
        await this.reload();
    }

    /* ------------------------------------------------------------------ */
    /* 外援（命令）写操作 —— 主进程 API 尚未实现，暂为空实现                */
    /* ------------------------------------------------------------------ */
    /* 下面所有方法均为「链路已铺好、等待后端填充」的占位：                  */
    /*   - pickZip / installFromZip / uninstall / exportToZip：待主进程实现 */
    /*   - openDirectory：待确定“命令目录”后接入 safeApi().system.*         */
    /* 前端组件在上层已通过 `instanceof FeatureNotSupportedError` 转 info，   */
    /* 其余错误统一 toast.error；空实现期间用户看到的是“即将上线”。          */

    /**
     * 弹出文件选择框，选择外援包（zip）。
     *
     * 主进程 API 尚未实现，当前一律抛出 {@link FeatureNotSupportedError}。
     */
    async pickZip(): Promise<string | null> {
        throw new FeatureNotSupportedError("本地安装外援即将上线");
    }

    /**
     * 从 zip 安装外援。
     *
     * 主进程 API 尚未实现，当前一律抛出 {@link FeatureNotSupportedError}。
     */
    async installFromZip(_zipPath: string): Promise<void> {
        throw new FeatureNotSupportedError("本地安装外援即将上线");
    }

    /**
     * 卸载指定外援。
     *
     * 主进程 API 尚未实现，当前一律抛出 {@link FeatureNotSupportedError}。
     */
    async uninstall(_id: string): Promise<void> {
        throw new FeatureNotSupportedError("卸载外援即将上线");
    }

    /**
     * 将指定外援导出为 zip。
     *
     * 主进程 API 尚未实现，当前一律抛出 {@link FeatureNotSupportedError}。
     */
    async exportToZip(_id: string, _name?: string): Promise<void> {
        throw new FeatureNotSupportedError("导出外援即将上线");
    }

    /**
     * 在系统文件管理器中打开外援目录。
     *
     * 主进程 API 尚未实现，当前一律抛出 {@link FeatureNotSupportedError}。
     */
    async openDirectory(): Promise<void> {
        throw new FeatureNotSupportedError("打开外援目录即将上线");
    }

    /**
     * 加载/刷新项目级命令。
     *
     * 先清空上一项目的命令，避免切换/拉取失败时残留；
     * 再向主进程请求最新项目级命令，失败不抛出（转存到 #error）。
     *
     * 通过 #reloadToken 避免并发 reload 时旧请求覆盖新项目的结果。
     */
    private async reload(): Promise<void> {
        const token = ++this.#reloadToken;

        // 清空上一项目残留
        this.#projectCommands = [];
        this.#isLoading = true;
        this.#error = null;

        try {
            const res: GetCmdsOutput = await safeApi().agent.getCmds({ scope: "project" });

            if (token !== this.#reloadToken) return;

            this.#projectCommands = res.items.map((cmd) =>
                withOrigin(cmd, "project"),
            );

            Logger.info(
                `[CommandsStore] loaded ${res.items.length} project commands`,
            );
        } catch (err) {
            if (token !== this.#reloadToken) return;

            this.#projectCommands = [];
            this.#error = err instanceof Error ? err.message : String(err);
            Logger.error("[CommandsStore] reload() failed", err);
        } finally {
            if (token === this.#reloadToken) {
                this.#isLoading = false;
            }
        }
    }
}

const KEY = Symbol.for("unigen.renderer.commandsStore");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const commandsStore: CommandsStore = ((globalThis as any)[KEY] ??=
    new CommandsStore());
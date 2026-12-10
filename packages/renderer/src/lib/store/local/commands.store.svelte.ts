// packages/renderer/src/lib/store/local/commands.store.svelte.ts
import { configStore } from "$lib/store/config.svelte";
import { safeApi } from "$lib/utils/api";
import { PinyinFuseSearch } from "$lib/utils/fuse";
import { hooks } from "$lib/utils/hook";
import type { ChatCommandBase as ChatCommand, GetCmdsOutput } from "@app/main/types";
import Logger from "electron-log/renderer";
import {
    BUILTIN_COMMANDS,
    type CommandOrigin,
    type GlobalCommandKind,
    type SourcedCommand,
} from "./cmd/builtin";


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

/**
 * 用户可编辑的命令字段。
 *
 * 与主进程 `updateCmdInputSchema.patch` 对齐：仅 id / label / icon / desc，
 * 其它字段（`userCmd` / `dev`）由系统维护，不允许用户直接修改。
 */
export type CommandEditablePatch = Partial<
    Pick<ChatCommand, "id" | "label" | "icon" | "desc">
>;

class CommandsStore {
    /** 全局/系统级命令（来自 API `scope: 'global'`） */
    #globalCommands = $state<SourcedCommand[]>([]);
    /** 项目级命令（来自 API `scope: 'project'`） */
    #projectCommands = $state<SourcedCommand[]>([]);
    #isLoading = $state(false);
    #error = $state<string | null>(null);
    /** 全局命令加载错误（外援管理界面专用）。 */
    #globalError = $state<string | null>(null);
    /** 全局命令加载中（外援管理界面专用）。 */
    #globalLoading = $state(false);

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
     * 可见的全局命令（外援管理界面专用）。
     *
     * 与 `#availableCommands` 的差别：
     * - 只包含 `scope: 'global'` 拉取到的命令，**不受项目级命令合并覆盖影响**；
     *   即使某条全局命令被同名项目命令“顶掉”，它仍然出现在这里——否则用户
     *   在外援管理里既看不到也无法卸载它。
     * - 不包含 `BUILTIN_COMMANDS`（内建），它们不在外援管理范围内。
     * - 与其它视图保持同一套 Dev 过滤语义：`showDevUI === false` 时排除
     *   `dev: true` 的命令。
     */
    #visibleGlobalCommands = $derived.by((): SourcedCommand[] => {
        const showDev = configStore.showDevUI;
        return showDev
            ? this.#globalCommands
            : this.#globalCommands.filter((cmd) => !cmd.dev);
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
     * 合并视图的搜索索引（基于 PinyinFuseSearch）。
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

    /**
     * 全局命令的搜索索引（外援管理界面专用）。
     *
     * 与 `#searcher` 分离：后者对应合并视图，前者只索引 `#visibleGlobalCommands`。
     * 使用数组下标作为 Fuse 的 id，依赖 `#globalSearcher` 与 `#visibleGlobalCommands`
     * 由同一响应式依赖链驱动，重建时机一致。
     */
    #globalSearcher = $derived.by(() => {
        return new PinyinFuseSearch(
            this.#visibleGlobalCommands.map((cmd, index) => ({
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

    /** 全局命令加载错误（外援管理界面专用）。 */
    get globalError() {
        return this.#globalError;
    }

    /** 全局命令加载中（外援管理界面专用）。 */
    get globalLoading() {
        return this.#globalLoading;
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
     * 命令覆盖，则它不会出现在结果中。**外援管理界面应改用 `filterGlobal`**，
     * 避免“被项目覆盖的全局命令”在管理界面缺位。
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
     * 仅过滤全局命令（外援管理界面专用）。
     *
     * 与 `filter` 的差异：
     * - 数据源是 `#visibleGlobalCommands`（已应用 Dev 过滤），**不受项目级
     *   合并覆盖影响**——即使某条全局命令被同名项目命令覆盖，它依然会被返回；
     * - 不包含 `BUILTIN_COMMANDS`（内建），内建命令不在外援管理范围内；
     * - 结果按 `kind` 过滤：
     *   - `undefined`：全部全局外援；
     *   - `"builtin"`：`userCmd !== true`（随应用提供）；
     *   - `"user"`：`userCmd === true`（用户安装）。
     *
     * 返回的每条命令 `origin` 都是 `"global"`。
     */
    filterGlobal(
        query: string,
        kind?: GlobalCommandKind,
    ): readonly ChatCommand[] {
        const commands = this.#visibleGlobalCommands;
        const q = query.trim();

        let results: readonly SourcedCommand[];
        if (!q) {
            results = commands;
        } else {
            results = this.#globalSearcher
                .search(q)
                .map((index) => commands[index as number])
                .filter((cmd): cmd is SourcedCommand => cmd !== undefined);
        }

        if (kind === "builtin") {
            return results.filter((cmd) => cmd.userCmd !== true);
        }
        if (kind === "user") {
            return results.filter((cmd) => cmd.userCmd === true);
        }
        return results;
    }

    /**
     * 初始化：拉取系统/全局命令。
     *
     * @param force 是否强制主进程重新扫描磁盘。
     *
     * 由应用启动时调用一次；幂等（重复调用仅刷新全局命令，不清空项目级命令）。
     * 若全局命令拉取失败，只清空全局命令并记录错误，不影响其它状态。
     */
    async init(force = false): Promise<void> {
        this.#globalLoading = true;
        try {
            const res: GetCmdsOutput = await safeApi().agent.getCmds({
                scope: "global",
                force,
            });

            this.#globalCommands = res.items.map((cmd) =>
                withOrigin(cmd, "global"),
            );
            this.#globalError = null;

            Logger.info(
                `[CommandsStore] loaded ${res.items.length} global commands`,
            );
        } catch (err) {
            this.#globalCommands = [];
            this.#globalError =
                err instanceof Error ? err.message : String(err);
            Logger.error("[CommandsStore] init() failed", err);
        } finally {
            this.#globalLoading = false;
        }
    }

    /**
     * 公开刷新入口：强制重新扫描全局 + 项目级命令。
     *
     * 供 UI 的「刷新」按钮与安装完成后的回读场景使用；与私有 `reload` 分离，
     * 便于后续在此挂钩“命令目录扫描”等扩展逻辑。
     */
    async refresh(): Promise<void> {
        await this.init(true);
        await this.reload(true);
    }

    /* ------------------------------------------------------------------ */
    /* 外援（命令）写操作                                                 */
    /* ------------------------------------------------------------------ */

    /**
     * 弹出文件选择框并从 zip 安装外援（命令）。
     *
     * 文件选择框由主进程弹出；安装成功后会强制重新扫描全局命令并刷新 store。
     * 用户取消时主进程返回 false，不触发刷新。
     */
    async installFromZip(): Promise<boolean> {
        const ok = await safeApi().agent.installCmdFromZip();
        if (ok) {
            await this.refresh();
        }
        return !!ok
    }

    /**
     * 卸载指定外援。
     *
     * 卸载成功后强制刷新命令列表。
     */
    async uninstall(id: string): Promise<boolean> {
        const ok = await safeApi().agent.uninstallCmd({ id });
        if (ok) {
            await this.refresh();
        }
        return !!ok;
    }

    /**
     * 将指定外援导出为 zip。
     */
    async exportToZip(id: string, name?: string): Promise<boolean> {
        return await safeApi().agent.exportCmd({ id, name });
    }

    /**
     * 修改命令元信息。
     *
     * - 仅允许修改 `id / label / icon / desc`；传 undefined 视为不改。
     * - 若 `id` 变更，主进程会前置检查目标 id 是否已被占用（用户目录或内置目录），
     *   冲突时整体失败，不做任何写入；通过后主进程会同步重命名目录。
     * - 修改成功后强制刷新 store，保证列表反映最新元信息。
     *
     * 返回值语义：
     * - `true`：主进程确认修改成功（含刷新完成）。
     * - `false`：主进程报告失败（`safeApi` 通常已处理 toast），调用方不必重复提示成功。
     *
     * 需要区别对待成功/失败（例如 InstalledTab 的编辑保存）时按返回值判断即可。
     */
    async update(id: string, patch: CommandEditablePatch): Promise<boolean> {
        const ok = await safeApi().agent.updateCmd({ id, patch });
        if (ok) {
            await this.refresh();
        }
        return !!ok;
    }

    /**
     * 在系统文件管理器中打开外援根目录（所有外援共享的根）。
     */
    async openDirectory(): Promise<void> {
        const path = await safeApi().system.getPath({
            name: "cmds"
        })

        if (path) {
            await safeApi().system.showItemInFolder({
                path
            })
        }
    }

    /**
     * 在系统文件管理器中定位到指定外援的目录。
     *
     * 与 `openDirectory` 的区别：后者打开整个外援根目录；本方法按 `id`
     * 定位到具体命令目录。
     */
    async openCommandDirectory(id: string): Promise<void> {
        const res = await safeApi().agent.getCmdPath({ id });
        if (!res) {
            // safeApi 已统一 toast 错误；此处不再重复提示。
            return;
        }
        if (!res.path) {
            throw new Error(`未找到命令目录: ${id}`);
        }
        await safeApi().system.showItemInFolder({ path: res.path });
    }

    /**
     * 加载/刷新项目级命令。
     *
     * @param force 是否强制主进程重新扫描磁盘。
     *
     * 先清空上一项目的命令，避免切换/拉取失败时残留；
     * 再向主进程请求最新项目级命令，失败不抛出（转存到 #error）。
     *
     * 通过 #reloadToken 避免并发 reload 时旧请求覆盖新项目的结果。
     */
    private async reload(force = false): Promise<void> {
        const token = ++this.#reloadToken;

        // 清空上一项目残留
        this.#projectCommands = [];
        this.#isLoading = true;
        this.#error = null;

        try {
            const res: GetCmdsOutput = await safeApi().agent.getCmds({
                scope: "project",
                force,
            });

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
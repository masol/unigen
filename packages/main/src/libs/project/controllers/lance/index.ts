// packages/main/src/libs/project/controllers/lance/index.ts
import { KcDirName, MetaDirname, SkillsDirName } from "$libs/const.js";
import type { KbRegistry } from "$libs/searchsrv/tables/kb-registry.js";
import type { PrologTable } from "$libs/searchsrv/tables/prolog-table.js";
import type { SkillTable } from "$libs/searchsrv/tables/skill-table.js";
import Logger from "electron-log/main.js";
import { join } from "node:path";
import { metaDirName, type IProjectContext } from "../../type.js";
import { BaseProjectController } from "../base.js";
import { isDirectory, ProjectSearchDB } from "./project-search-db.js";

export const lanceDirName = "lance";

export class LanceDB extends BaseProjectController {
    static readonly serviceKey = Symbol.for("project.controller.LanceDB");

    static ensure(ctx: IProjectContext): LanceDB {
        return this.coreEnsure(this, ctx);
    }

    #opened = false;
    #search?: ProjectSearchDB;
    #opening: Promise<void> | null = null;

    constructor(ctx: IProjectContext) {
        super(ctx);
    }

    get opened(): boolean {
        return this.#opened && this.#search?.opened === true;
    }

    get search(): ProjectSearchDB {
        if (!this.#search) {
            throw new Error("[LanceDB] 检索库尚未打开，无法访问 search。");
        }
        return this.#search;
    }

    get skill(): SkillTable {
        return this.search.skill;
    }

    get kb(): KbRegistry {
        return this.search.kb;
    }

    /**
     * Prolog clause 检索表（LanceDB 侧）。
     *
     * 注意：`prolog` 表只承载**检索副本**；真相源始终是 `PrjDB`（SQLite）。
     * 上层通过 `PrologSyncService` 从 SQLite 同步过来；直接操作本表的
     * 场景很少（一般是只读检索）。
     *
     * 未打开（opened=false）时访问会抛错 —— 调用方应先 `LanceDB.ensure(prj)`
     * 且确保已 `open()` 过（启动编排处理）。
     */
    get prolog(): PrologTable {
        return this.search.prolog;
    }

    /**
     * 按需打开检索库（create on demand）。
     *
     * 与 `PrjDB.ensureOpen()` 对齐的设计：让任何 tool / 服务层可以无
     * 前置地直接使用 LanceDB，不必依赖"启动编排会 open"。
     *
     * 语义：
     *   - 已打开 → 直接 return（O(1)）；
     *   - 正在打开中 → 复用同一 Promise（避免与并发的 `#search` 创建
     *     打架、防止两份 ProjectSearchDB 同时存在）；
     *   - 否则 → 调 `open()` 走一次完整尝试。
     *
     * 与 `open()` 的差异：`open()` 是"做一次打开动作"的原始入口，
     * 会有多次尝试 + warn 日志；`ensureOpen()` 是给调用方用的门面：
     * 保证返回后要么 `opened=true`，要么"尽力尝试后依然 false"。
     * 调用方仍须 `if (!lanceDB.opened)` 兜底判断（LanceDB 打开失败不可
     * 避免，例如磁盘满 / storage 故障）。
     */
    async ensureOpen(): Promise<void> {
        if (this.opened) return;
        if (this.#opening) return this.#opening;

        this.#opening = this.open().finally(() => {
            this.#opening = null;
        });
        return this.#opening;
    }

    /**
     * 打开项目级检索库。
     *
     * 打开失败只记录日志并释放资源，不向上抛异常。
     * 首次同步由 ProjectSearchDB 根据 markFirstCreate() 自行完成
     * （onEmbeddingReady / onEmbeddingChanged 两条路径都覆盖），此处不再
     * 重复触发一次 syncFromDirectories —— 否则首次打开时 skill / kb 的
     * 全量 embedding 会被白算两遍。
     *
     * 允许重入：若上一次打开残留了未释放的实例，先 close 再重建。
     */
    async open(): Promise<void> {
        if (this.opened) return;

        if (this.#search) {
            this.close();
        }

        try {
            const dbDir = join(this.ctx.path, metaDirName, lanceDirName);

            const search = new ProjectSearchDB(
                dbDir,
                this.ctx.getPath([MetaDirname, KcDirName]),
                this.ctx.getPath([MetaDirname, SkillsDirName]),
            );
            this.#search = search;

            const isFirst = !(await isDirectory(dbDir));
            if (isFirst) {
                search.markFirstCreate();
            }

            await search.open();

            if (!search.opened) {
                Logger.warn("[LanceDB] 检索库未打开，LanceDB 不可用。");
                return;
            }

            this.#opened = true;
        } catch (error) {
            Logger.error("[LanceDB] 打开失败，LanceDB 不可用。", error);
            this.close();
        }
    }

    /**
     * 响应全局 Embedding 变化。
     *
     * 项目管理处监听 appLife.onEmbedSwitch 后调用本函数即可。
     * 禁用/降级不会重建：旧索引保留，检索自动退化为 FTS；
     * 仅模型/维度真正变更时，由 ProjectSearchDB.onEmbeddingChanged
     * 内部从源目录全量重灌。
     */
    async onEmbedSwitch(): Promise<void> {
        try {
            if (!this.opened) {
                await this.open();
                return;
            }
            await this.search.refreshEmbedding();
        } catch (error) {
            Logger.error("[LanceDB] 响应 Embedding 变更失败。", error);
        }
    }

    close(): void {
        this.#search?.close();
        this.#search = undefined;
        this.#opened = false;
    }
}
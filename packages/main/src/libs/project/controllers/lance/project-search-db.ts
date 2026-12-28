import type {
    EmbeddingState,
} from "$libs/searchsrv/embedding/embedding-manager.js";
import { PROLOG_TABLE, SKILL_TABLE } from "$libs/searchsrv/schema.js";
import { SearchDbBase } from "$libs/searchsrv/search-db-base.js";
import { KbRegistry } from "$libs/searchsrv/tables/kb-registry.js";
import { PrologTable } from "$libs/searchsrv/tables/prolog-table.js";
import { SkillTable } from "$libs/searchsrv/tables/skill-table.js";
import Logger from "electron-log/main.js";
import { stat } from "node:fs/promises";

export async function isDirectory(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isDirectory();
    } catch {
        return false;
    }
}

/**
 * 项目级检索库。
 *
 * 完全复用 searchsrv 的 SearchDbBase / SkillTable / KbRegistry / PrologTable。
 *
 * 同步策略：
 * - 首次创建目录：必须同步一次。
 *   · 嵌入已就绪 → 由 onEmbeddingChanged 以真实向量同步
 *   · 嵌入未就绪 → 由 onEmbeddingReady 以零向量占位同步
 * - 嵌入真正变更（模型/维度不同）：onEmbeddingChanged 全量重灌（含 Prolog 表）。
 * - 嵌入禁用/降级：基类只调用 onEmbeddingReady，保留旧索引，
 *   检索自动退化为 FTS；恢复同一模型时不重建。
 * - 非首次创建且嵌入无变化：不同步，保留现有索引。
 *
 * 维度自愈：
 * - onEmbeddingReady 每次都会对 skill / prolog 表做 alignVectorSize，
 *   把"首次无 embed 时以占位维度建的表"按当前 embedSize 重建；
 *   维度一致时只做一次 schema 读，无 embedding 成本。
 *
 * Prolog 表说明：
 * - PrologTable 与其他表不同，其数据由 PrologStore（SQLite 写入后 mark
 *   dirty）→ ProjectSearchDB.syncFromDirectories / PrologSyncService 驱动。
 * - 本类只在 onEmbedding* 时负责"表初始化（init）"与"按新 Embedding 重算
 *   既有向量"；真正的 clause 写入由 PrologSyncService 按 dirty 触发。
 */
export class ProjectSearchDB extends SearchDbBase {
    #skill: SkillTable | null = null;
    #kb: KbRegistry | null = null;
    #prolog: PrologTable | null = null;
    #firstCreate = false;

    constructor(
        private readonly dir: string,
        private readonly kcDir: string,
        private readonly skillsDir: string,
    ) {
        Logger.debug("kcdir,skillsDir...", kcDir, skillsDir, dir);
        super();
    }

    protected dbPath(): string {
        return this.dir;
    }

    /** 由 LanceDB.open() 在目录首次创建时调用。 */
    markFirstCreate(): void {
        this.#firstCreate = true;
    }

    get skill(): SkillTable {
        if (!this.#skill) {
            throw new Error("[LanceDB] skill 表未就绪。");
        }
        return this.#skill;
    }

    get kb(): KbRegistry {
        if (!this.#kb) {
            throw new Error("[LanceDB] 知识库注册表未就绪。");
        }
        return this.#kb;
    }

    get prolog(): PrologTable {
        if (!this.#prolog) {
            throw new Error("[LanceDB] prolog 表未就绪。");
        }
        return this.#prolog;
    }

    async #ensureTables(): Promise<void> {
        if (!this.#skill) {
            this.#skill = new SkillTable(this, SKILL_TABLE);
            await this.#skill.init();
        }
        this.#kb ??= new KbRegistry(this);
        if (!this.#prolog) {
            this.#prolog = new PrologTable(this, PROLOG_TABLE);
            await this.#prolog.init();
        }
    }

    protected async onEmbeddingReady(): Promise<void> {
        if (!this.opened) return;
        await this.#ensureTables();

        // 自愈：占位维度的表（首次无 embed 时以 PLACEHOLDER_VEC_SIZE 建）
        // 在 embed 就绪后按当前 embedSize 重建，避免语义检索静默退化为 FTS。
        // 维度一致时 alignVectorSize 只读一次 schema，无 embedding 成本。
        // （与 GlobalSearchDB.onEmbeddingReady 的 tool/skill/mcp 自愈同模式。）
        await this.skill.alignVectorSize();
        await this.prolog.alignVectorSize();

        if (this.#firstCreate) {
            this.#firstCreate = false;
            await this.syncFromDirectories();
        }
    }

    protected async onEmbeddingChanged(
        _previous: EmbeddingState | null,
    ): Promise<void> {
        if (!this.opened) return;
        await this.#ensureTables();

        // 嵌入真正变更时，无论是否首次都必须全量重灌。
        this.#firstCreate = false;
        await this.syncFromDirectories();
        await this.#reindexProlog();
    }

    /**
     * 按当前 Embedding 全量重算 Prolog 表向量。
     *
     * 为什么需要单独一步：`syncFromDirectories` 只扫描 skill / kb 目录，
     * prolog 表的内容来自 SQLite 真相源，不在目录扫描范围内。嵌入模型
     * 变更时：
     *   - 维度变了 → 检索侧 requestAlign 会自愈，但在此之前会先退回 FTS；
     *   - 维度没变 → 没有任何自愈入口，旧模型向量会静默地给出错误语义排序。
     * 这里主动 `rebuild(rows)`（等价 replaceAll，按当前模型重算 vector），
     * 一次性把两种情况都覆盖。
     *
     * 只处理既有行：不新增/删除 clause（那由 PrologSyncService 按 dirty 负责）。
     * 表为空时直接返回，无 embedding 成本。
     */
    async #reindexProlog(): Promise<void> {
        const prolog = this.#prolog;
        if (!prolog) return;

        const rows = await prolog.queryAll();
        if (rows.length === 0) return;

        await prolog.rebuild(rows);

        Logger.debug(
            `[Search] 项目 Prolog 表已按新 Embedding 重建，行数=${rows.length}。`,
        );
    }

    async syncFromDirectories(): Promise<void> {
        if (!this.opened) return;

        if (await isDirectory(this.skillsDir)) {
            await this.skill.syncSkillsFromDirectory(this.skillsDir);
        } else {
            Logger.debug(
                `[LanceDB] 项目级skills 目录不存在，跳过技能入库: ${this.skillsDir}`,
            );
        }

        if (await isDirectory(this.kcDir)) {
            await this.kb.syncKnowledgeBasesFromDirectory(this.kcDir);
        } else {
            Logger.debug(
                `[LanceDB] 项目级kc 目录不存在，跳过知识库入库: ${this.kcDir}`,
            );
        }
    }

    close(): void {
        this.#skill?.close();
        this.#kb?.closeAll();
        this.#prolog?.close();

        this.#skill = null;
        this.#kb = null;
        this.#prolog = null;

        super.close();
    }
}
// packages/main/src/libs/searchsrv/global-search-db.ts
import { KcDirName, SkillsDirName } from "$libs/const.js";
import { dataCenter } from "$libs/utils/sys/data.js";
import Logger from "electron-log/main.js";
import { pathExists } from "fs-extra";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { throwPrecondition } from "../utils/err.js";
import { globalSkillDir, lanceGlobalDir } from "../utils/sys/dir.js";
import type { EmbeddingState } from "./embedding/embedding-manager.js";
import {
    getIndexStatusService,
    withIndexActivity,
} from "./index-status.js";
import {
    scanKnowledgeBaseDirectories,
    type ScannedKnowledgeBase,
} from "./kb-loader.js";
import {
    KB_CATALOG_TABLE,
    KB_PREFIX,
    MCP_CATALOG_TABLE,
    SKILL_TABLE,
    TOOL_TABLE,
} from "./schema.js";
import {
    SearchDbBase,
    type EmbeddingReindexProgressReporter,
} from "./search-db-base.js";
import type { SearchTableBase } from "./search-table-base.js";
import { parseSkillFile, scanSkillsFromDirectory } from "./skill-loader.js";
import { KbRegistry } from "./tables/kb-registry.js";
import { KbTable } from "./tables/kb-table.js";
import { McpCatalogTable } from "./tables/mcp-catalog-table.js";
import { SkillTable, type SkillInput } from "./tables/skill-table.js";
import { ToolTable } from "./tables/tool-table.js";

const GLOBAL_SEARCH_DB_KEY = Symbol.for("unigen.singleton.globalSearchDB");

export class GlobalSearchDB extends SearchDbBase {
    static get instance(): GlobalSearchDB {
        return getGlobalSearchDB();
    }

    #tool: ToolTable | null = null;
    #skill: SkillTable | null = null;
    #mcpCatalog: McpCatalogTable | null = null;
    #kb: KbRegistry | null = null;

    protected dbPath(): string {
        return lanceGlobalDir();
    }

    get tool(): ToolTable {
        if (!this.#tool) {
            throw new Error(
                "[Search] tool 表未就绪：请先调用 open()。",
            );
        }
        return this.#tool;
    }

    get skill(): SkillTable {
        if (!this.#skill) {
            throw new Error(
                "[Search] skill 表未就绪：请先调用 open()。",
            );
        }
        return this.#skill;
    }

    get mcpCatalog(): McpCatalogTable {
        if (!this.#mcpCatalog) {
            throw new Error(
                "[Search] mcp_catalog 表未就绪：请先调用 open()。",
            );
        }
        return this.#mcpCatalog;
    }

    get kb(): KbRegistry {
        if (!this.#kb) {
            throw new Error("[Search] 知识库注册表未就绪。");
        }
        return this.#kb;
    }

    /**
     * 已知 Skill 扫描根目录集合（按覆盖优先级排序，后者覆盖前者）。
     *
     * 与 `syncSystemSkills` 共用同一份来源，保证强制更新和增量同步
     * 对 skill id 的计算口径完全一致。
     */
    private getSkillRoots(): string[] {
        return Array.from(
            new Set([
                dataCenter.pathInRes(SkillsDirName),
                globalSkillDir(),
            ]),
        );
    }

    public async syncSystemSkills(): Promise<void> {
        const skTable = this.skill;
        const dirs = this.getSkillRoots();

        const status = getIndexStatusService();
        const scanId = "skill-scan";
        status.setStatus(scanId, {
            phase: "scheduling",
            message: "正在扫描 Skill 目录",
            detail: "检查新增或变更的 Skill；未变化的 Skill 不会重算向量。",
        });

        try {
            // 三个技能根一次性扫描，再做增量同步。顺序即覆盖优先级：
            // 后面扫到的 skill（同 id）会覆盖前面的：
            //   resources/skills      —— 内建技能（只读，随发行包提供）
            //   userData/data/skills  —— 历史安装位置（旧版本可能装在这里，兼容保留）
            //   globalSkillDir()      —— 用户安装技能的“唯一真源”，
            //                            install / uninstall / toSkillSearchItem(userSkill)
            //                            全部以该目录为判断依据。
            //
            // 关键 bug 背景：旧实现只扫描前两个目录，未扫描 globalSkillDir()，
            // 导致用户安装的 skill 不出现在 incoming 集合里，而 syncSkillsIncremental
            // 的语义是“扫不到就从检索库删除”，于是重启后每次都被清理。
            // 上面前两个是内建/历史路径，因此表现为“内置一直有、用户安装重启就丢”。
            //
            // 三者若指向同一目录，Set 会自动去重，无额外 IO 成本。
            const merged = new Map<string, SkillInput>();

            for (const dir of dirs) {
                if (!(await pathExists(dir))) continue;

                const skills = await scanSkillsFromDirectory(dir);
                for (const skill of skills) {
                    merged.set(skill.id, {
                        id: skill.id,
                        name: skill.name,
                        description: skill.description,
                        path: skill.path,
                        dir: skill.dir,
                        text: skill.text,
                        metadata: skill.metadata,
                    });
                }
            }

            Logger.debug(
                `[Search] 系统 Skill 同步: 扫描目录=${dirs.length}, 合并后条目数=${merged.size}`,
            );

            await skTable.syncSkillsIncremental(Array.from(merged.values()));
        } finally {
            status.setStatus(scanId, null);
        }
    }

    /**
     * 强制更新指定 skill：从磁盘重新读取 SKILL.md，直接覆盖检索库。
     *
     * 与 `syncSystemSkills` 的差异：
     * - 不做 diff，不比较 name/description，无论是否变化都会重写（重算向量）；
     * - 只处理单个 skill 目录，不扫描其它 skill。
     *
     * @param skillDir SKILL.md 所在目录（绝对路径）。
     * @param rootDir  可选，skill 扫描根；缺省时从已知 skill 根中自动匹配。
     */
    async forceReloadSkill(
        skillDir: string,
        rootDir?: string,
    ): Promise<void> {
        const dir = resolve(skillDir);
        const root = await this.#resolveSkillRoot(dir, rootDir);
        const skillMd = join(dir, "SKILL.md");

        const parsed = await parseSkillFile(skillMd, root);
        if (!parsed) {
            throwPrecondition(
                `[Search] 无法解析 Skill（SKILL.md 缺失或 front-matter 非法）: ${skillMd}`,
            );
        }

        await withIndexActivity(
            `skill-force:${parsed.id}`,
            {
                phase: "rebuilding",
                message: `正在强制更新 Skill: ${parsed.name}`,
                detail: "该 Skill 的检索向量将被重新计算。",
            },
            async () => {
                await this.skill.addSkill({
                    id: parsed.id,
                    name: parsed.name,
                    description: parsed.description,
                    path: parsed.path,
                    dir: parsed.dir,
                    text: parsed.text,
                    metadata: parsed.metadata,
                });
            },
        );

        Logger.debug(`[Search] Skill 已强制更新: ${parsed.id}`);
    }

    /**
     * 强制更新全部 skill：扫描所有已知 skill 根目录，全量替换检索库。
     *
     * 与 `syncSystemSkills` 的差异：
     * - 不跳过未变化的 skill，所有条目都会重新计算 embedding；
     * - 使用 replaceAll 语义（`syncSkills`），比增量更新更慢但更彻底；
     * - 适合用户手动"刷新全部 Skill 索引"的场景。
     */
    async forceSyncAllSkills(): Promise<void> {
        const dirs = this.getSkillRoots();
        const merged = new Map<string, SkillInput>();

        for (const dir of dirs) {
            if (!(await pathExists(dir))) continue;

            const skills = await scanSkillsFromDirectory(dir);
            for (const skill of skills) {
                merged.set(skill.id, {
                    id: skill.id,
                    name: skill.name,
                    description: skill.description,
                    path: skill.path,
                    dir: skill.dir,
                    text: skill.text,
                    metadata: skill.metadata,
                });
            }
        }

        await withIndexActivity(
            "skill-force-all",
            {
                phase: "rebuilding",
                message: `正在强制重建全部 Skill 索引（${merged.size} 条）`,
                detail: "全部 Skill 的检索向量将被重新计算；期间 Skill 检索结果可能不完整。",
            },
            async () => {
                await this.skill.syncSkills(Array.from(merged.values()));
            },
        );

        Logger.info(
            `[Search] 全部 Skill 已强制重建: 共 ${merged.size} 条。`,
        );
    }

    /**
     * 启动期知识库同步。
     *
     * 两个关键点：
     *   1. 先把 res / data 两个根的扫描结果合并，再一次性交给
     *      KbRegistry.syncKnowledgeBases。原实现分别调用两次
     *      syncKnowledgeBasesFromDirectory，每次都会 catalog.syncCatalog
     *      全量替换，导致 data 那次把 res 独有条目从目录中抹掉。
     *   2. KbRegistry.syncKnowledgeBases 内部做差量：只重建新增 /
     *      meta 变化的库，删除磁盘上已移除的库，已存在且未变化的库完全
     *      跳过内容重建——避免每次启动都重建全部 kb 表（利用 LanceDB
     *      跨进程持久化）。
     *
     * 合并语义与 syncSystemSkills 一致：同一 id 时 data 覆盖 res。
     */
    public async syncSystemKC(): Promise<void> {
        const kcTable = this.kb;

        const dirs = [
            dataCenter.pathInRes(KcDirName),
            dataCenter.pathInData(KcDirName),
        ];

        const status = getIndexStatusService();
        const scanId = "kb-scan";
        status.setStatus(scanId, {
            phase: "scheduling",
            message: "正在扫描知识库目录",
            detail: "仅重建新增或描述变化的知识库；未变化的库不会重算。",
        });

        try {
            const merged = new Map<string, ScannedKnowledgeBase>();

            for (const dir of dirs) {
                if (!(await pathExists(dir))) continue;

                const scanned = await scanKnowledgeBaseDirectories(dir);
                for (const kb of scanned) {
                    merged.set(kb.id, kb);
                }
            }

            Logger.debug(
                `[Search] 系统知识库扫描: 目录数=${dirs.length}, 合并后条目数=${merged.size}`,
            );

            await kcTable.syncKnowledgeBases(Array.from(merged.values()));
        } finally {
            status.setStatus(scanId, null);
        }
    }

    private async syncPathsInOrder(
        paths: string[],
        sync: (path: string) => Promise<void>,
    ): Promise<void> {
        for (const path of paths) {
            if (await pathExists(path)) {
                await sync(path);
            }
        }
    }

    /**
     * 无论是否配置 embed_model 都初始化 tool/skill/mcp_catalog/kb。
     * - 已存在表：直接打开，FTS 可用
     * - 不存在表：无 embedding 时用 1 维占位向量建空表，FTS 可用；
     *   之后配置 embedding 会由 onEmbeddingChanged -> reindexAll 重建
     *
     * 每次就绪都会对每张表执行 alignVectorSize 做自愈：
     * 历史遗留的 1 维表（首次无 embed 时创建、后续未触发全量重建）
     * 会在这一步被按当前 embedSize 修复，无需用户清 search_inited。
     * 维度一致时只做一次 schema 读，无 embedding 成本。
     *
     * 知识库表补充：KbTable 是动态表（每个 kbId 一张），不像 tool/skill
     * 那样可以靠固定表名 init 打开。二次启动 search_inited 已为 true，
     * syncKnowledgeBases 不会被调用；若此处不主动从 catalog 恢复，
     * KbRegistry.tables 会保持为空，检索会因 has(kbId) 为 false 跳过。
     */
    protected async onEmbeddingReady(): Promise<void> {
        if (!this.opened) return;

        this.#tool ??= new ToolTable(this, TOOL_TABLE);
        await this.#tool.init();
        await this.#tool.alignVectorSize();

        this.#skill ??= new SkillTable(this, SKILL_TABLE);
        await this.#skill.init();
        await this.#skill.alignVectorSize();

        this.#mcpCatalog ??= new McpCatalogTable(this, MCP_CATALOG_TABLE);
        await this.#mcpCatalog.init();
        await this.#mcpCatalog.alignVectorSize();

        this.#kb ??= new KbRegistry(this);
        await this.#kb.restore();
    }

    /**
     * Embedding 变化时的全量重建。
     *
     * 全量重建是必要的：所有向量必须用新模型重算，否则检索会因为
     * 维度不匹配或语义漂移而失效。
     *
     * 顺序：
     *   1. onEmbeddingReady：初始化 tool/skill/mcp_catalog/kb 注册表
     *   2. kb.reindexCatalog：catalog 使用独立 schema，必须单独重建
     *   3. reindexAll：重建剩余 managed 数据表
     *
     * mcp_catalog 与 tool/skill 一样走通用重建路径，因此排除在
     * kb.reindexCatalog 之外，由 reindexAll 处理。
     */
    protected async onEmbeddingChanged(
        previous: EmbeddingState | null,
        reportProgress?: EmbeddingReindexProgressReporter,
    ): Promise<void> {
        Logger.info(
            `[Search] 开始按新 Embedding 重建全局检索表，旧模型=${previous?.modelKey ?? "none"
            }`,
        );

        await this.onEmbeddingReady();

        reportProgress?.({
            message: "正在重建知识库目录向量…",
            completed: 0,
            total: 0,
        });

        if (this.opened) {
            // catalog 使用独立 schema，必须单独重建，不能走通用 kb 表路径。
            await this.kb.reindexCatalog();
        }

        await this.reindexAll(reportProgress);

        Logger.info("[Search] 全局检索表已按新 Embedding 重建完成。");
    }

    async reindexAll(
        reportProgress?: EmbeddingReindexProgressReporter,
    ): Promise<void> {
        if (!this.opened || !this.embedReady) return;

        const names = (await this.db.tableNames()).filter((name) =>
            this.isManagedTable(name),
        );

        for (let i = 0; i < names.length; i++) {
            const name = names[i];

            const table = await this.resolveManagedTable(name);
            const rows = await table.queryAll();
            await table.rebuild(rows);

            reportProgress?.({
                name,
                completed: i + 1,
                total: names.length,
            });

            Logger.debug(
                `[Search] 表 [${name}] 已按新向量维度重建，行数=${rows.length}。`,
            );
        }
    }

    /**
     * 按当前 fts_tokenizer 重建所有受管表的全文检索索引。
     *
     * 与 reindexAll 的区别：
     * - reindexAll 是 embedding 变化触发的全量向量重建；
     * - 本方法只重建 FTS 索引，不重算向量，不依赖 embedding。
     *
     * 包含 kb_catalog：它使用独立 schema，但同样有 FTS 索引，
     * 不能用 isManagedTable + resolveManagedTable 的通用路径处理。
     *
     * 单表失败不会中断整体流程，失败表通过返回值交给调用方汇报。
     */
    public async recreateFtsIndexes(
        onTable?: (info: {
            name: string;
            index: number;
            total: number;
        }) => void,
    ): Promise<Array<{ table: string; error: unknown }>> {
        const tables = await this.collectFtsTables();
        const failures: Array<{ table: string; error: unknown }> = [];

        for (let i = 0; i < tables.length; i++) {
            const table = tables[i];
            onTable?.({
                name: table.name,
                index: i,
                total: tables.length,
            });

            try {
                await table.recreateFtsIndexes();
            } catch (error) {
                Logger.warn(
                    `[Search] 表 [${table.name}] 全文检索索引重建失败。`,
                    error,
                );
                failures.push({ table: table.name, error });
            }
        }

        return failures;
    }

    /**
     * 收集需要重建 FTS 索引的表。
     *
     * - tool / skill / mcp_catalog：固定表；
     * - kb_catalog：独立 catalog 表；
     * - kb_*：知识库 chunk 表，可能尚未加载，需要按表名解析。
     *
     * staging / backup 表是全量替换期间的临时表，跳过。
     */
    private async collectFtsTables(): Promise<SearchTableBase[]> {
        const names = (await this.db.tableNames()).slice().sort();
        const tables: SearchTableBase[] = [];

        for (const name of names) {
            if (name.includes("__rebuild_") || name.includes("__old_")) {
                continue;
            }

            if (name === TOOL_TABLE) {
                tables.push(this.tool);
                continue;
            }

            if (name === SKILL_TABLE) {
                tables.push(this.skill);
                continue;
            }

            if (name === MCP_CATALOG_TABLE) {
                tables.push(this.mcpCatalog);
                continue;
            }

            if (name === KB_CATALOG_TABLE) {
                tables.push(await this.kb.getCatalogTable());
                continue;
            }

            if (name.startsWith(KB_PREFIX)) {
                tables.push(await this.resolveManagedTable(name));
            }
        }

        return tables;
    }

    /**
     * 判断是否为需要通用重建的 managed table。
     *
     * 刻意排除 kb_catalog：它使用 KbCatalogTable 的独立 schema
     * （name/description），与 KbTable 的 chunk schema 不同。
     * 若在此处命中，会被 resolveManagedTable 兜底成 KbTable，
     * 进而被 KbTable schema 的 staging table 覆盖，导致 catalog
     * 字段丢失。catalog 由 kb.reindexCatalog 单独处理。
     *
     * mcp_catalog 与 tool / skill 同构，走通用重建路径。
     */
    private isManagedTable(name: string): boolean {
        if (
            name === TOOL_TABLE ||
            name === SKILL_TABLE ||
            name === MCP_CATALOG_TABLE
        ) {
            return true;
        }
        if (name === KB_CATALOG_TABLE) return false;
        return name.startsWith(KB_PREFIX);
    }

    private async resolveManagedTable(
        name: string,
    ): Promise<SearchTableBase> {
        if (name === TOOL_TABLE) return this.tool;
        if (name === SKILL_TABLE) return this.skill;
        if (name === MCP_CATALOG_TABLE) return this.mcpCatalog;

        const loaded = this.kb
            .entries()
            .find(([, table]) => table.name === name);
        if (loaded) return loaded[1];

        const table = new KbTable(this, name);
        await table.init();
        return table;
    }

    /**
     * 解析 skill 目录所属的扫描根。
     *
     * - 显式传入 rootDir：校验 skillDir 确实位于其下；
     * - 未传入：从已知 skill 根中匹配一级子目录。
     *
     * 之所以要求一级子目录：`scanSkillsFromDirectory` 使用 `\*\/SKILL.md`
     * 扫描，skill 的 id 由相对扫描根的一级目录名决定；强制更新必须保持
     * 同一口径，否则会写入与增量同步不一致的 id。
     */
    async #resolveSkillRoot(
        skillDir: string,
        explicit?: string,
    ): Promise<string> {
        if (explicit) {
            const root = resolve(explicit);
            const rel = relative(root, skillDir);
            if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
                return root;
            }
            throwPrecondition(
                `[Search] skillDir 不在 rootDir 下: ${skillDir} / ${root}`,
            );
        }

        for (const root of this.getSkillRoots()) {
            const rel = relative(root, skillDir);
            if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
            if (!rel.includes(sep)) return root;
        }

        throwPrecondition(
            `[Search] 无法确定 Skill 根目录，请显式传入 rootDir: ${skillDir}`,
        );
    }

    close(): void {
        this.#tool?.close();
        this.#skill?.close();
        this.#mcpCatalog?.close();
        this.#kb?.closeAll();

        this.#tool = null;
        this.#skill = null;
        this.#mcpCatalog = null;
        this.#kb = null;

        super.close();
    }
}

export function getGlobalSearchDB(): GlobalSearchDB {
    const g = globalThis as unknown as Record<
        symbol,
        GlobalSearchDB | undefined
    >;

    return (g[GLOBAL_SEARCH_DB_KEY] ??= new GlobalSearchDB());
}
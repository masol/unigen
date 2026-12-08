// packages/main/src/libs/searchsrv/tables/kb-registry.ts
import Logger from "electron-log/main.js";
import { createHash, randomUUID } from "node:crypto";
import pMap from "p-map";
import { throwPrecondition } from "../../utils/err.js";
import { loadTextFile } from "../file-text-loader.js";
import { withIndexActivity } from "../index-status.js";
import {
    scanKnowledgeBaseDirectories,
    scanKnowledgeBaseDirectory,
    type ScannedKnowledgeBase,
} from "../kb-loader.js";
import { KB_PREFIX } from "../schema.js";
import type { SearchDbBase } from "../search-db-base.js";
import type { SearchOptions } from "../types.js";
import { KbCatalogTable, type KbCatalogRow } from "./kb-catalog-table.js";
import { KbTable, type KbDocumentInput } from "./kb-table.js";

/**
 * 文件级并行度：与 skill-loader 保持一致，仅用于文件读取。
 */
const FILE_CONCURRENCY = 8;

/**
 * 知识库注册表：管理多个 KbTable 的生命周期，并提供目录级检索。
 *
 * 渐进式调用流程（推荐）：
 *   1. searchKnowledgeBases(query)   先选库，拿到候选 kbId
 *   2. get(kbId).searchChunks(query) 再进库检索 chunk
 *
 * 已确定目标库时可直接调用 get(kbId)，跳过目录检索。
 *
 * 生命周期与同步路径：
 *   - 加载：restore，由 GlobalSearchDB.onEmbeddingReady 在每次启动时调用；
 *     从 catalog 恢复所有已登记知识库的表到内存 Map。tool/skill 表靠
 *     固定表名 init 即完成加载，KbTable 是动态表，必须有这一步等价入口。
 *   - 单库增量：syncKnowledgeBaseFromDir / removeKnowledgeBase，只处理单个库，
 *     不 readdir 根目录、不触碰其它库。upsert / install / delete 走这里。
 *   - 启动差量：syncKnowledgeBases，由 syncSystemKC 调用；只重建「新增」或
 *     「meta 变化」的库，并删除磁盘上已移除的库。
 *   - Embedding 全量：reindexCatalog，仅由 onEmbeddingChanged 调用；
 *     catalog 使用独立 schema，不能走 KbTable 通用重建路径。
 */
export class KbRegistry {
    private readonly tables = new Map<string, KbTable>();
    private catalog: KbCatalogTable | null = null;
    private catalogReady: Promise<void> | null = null;

    constructor(
        private readonly host: SearchDbBase,
        private readonly prefix = KB_PREFIX,
    ) { }

    buildTableName(collection: string): string {
        const normalized = collection.trim().toLowerCase();
        const safe = normalized
            .replace(/[^a-z0-9_]+/g, "_")
            .replace(/^_+|_+$/g, "");

        if (!safe) {
            const hash = createHash("sha1")
                .update(collection)
                .digest("hex")
                .slice(0, 16);
            return `${this.prefix}${hash}`;
        }

        // 目录名作为知识库 id 时可能包含 [a-z0-9_] 之外的任意字符
        // （中文、连字符、点、空格等）。所有非 [a-z0-9_] 字符都追加短 hash，
        // 避免不同目录被 normalize 后碰撞到同一表名。
        // 纯 ASCII 且仅含 [a-z0-9_] 的合法名保持原表名。
        if (/[^a-z0-9_]/.test(normalized)) {
            const hash = createHash("sha1")
                .update(collection)
                .digest("hex")
                .slice(0, 8);
            return `${this.prefix}${safe}_${hash}`;
        }

        return `${this.prefix}${safe}`;
    }

    async ensure(collection: string): Promise<KbTable> {
        const cached = this.tables.get(collection);
        if (cached) return cached;

        const table = new KbTable(this.host, this.buildTableName(collection));
        await table.init();
        this.tables.set(collection, table);

        Logger.debug(
            `[Search] 知识库 [${collection}] -> 表 [${table.name}] 已就绪`,
        );
        return table;
    }

    get(collection: string): KbTable {
        const table = this.tables.get(collection);
        if (!table) {
            throwPrecondition(
                `[Search] 知识库 [${collection}] 未加载，请先调用 ensure。`,
            );
        }
        return table;
    }

    tryGet(collection: string): KbTable | undefined {
        return this.tables.get(collection);
    }

    has(collection: string): boolean {
        return this.tables.has(collection);
    }

    listLoaded(): string[] {
        return Array.from(this.tables.keys());
    }

    entries(): Array<[string, KbTable]> {
        return Array.from(this.tables.entries());
    }

    closeAll(): void {
        for (const table of this.tables.values()) {
            table.close();
        }
        this.tables.clear();

        this.catalog?.close();
        this.catalog = null;
        this.catalogReady = null;
    }

    async drop(collection: string): Promise<void> {
        const tableName = this.buildTableName(collection);
        this.tables.get(collection)?.close();
        this.tables.delete(collection);

        try {
            await this.host.db.dropTable(tableName);
            Logger.debug(`[Search] 已删除知识库表 [${tableName}]`);
        } catch (error) {
            Logger.warn(`[Search] 删除知识库表 [${tableName}] 失败:`, error);
        }
    }

    // ------------------------------------------------------------
    // 知识库目录相关能力
    // ------------------------------------------------------------

    private async ensureCatalog(): Promise<KbCatalogTable> {
        if (this.catalog) return this.catalog;

        if (!this.catalogReady) {
            this.catalogReady = (async () => {
                const table = new KbCatalogTable(this.host);
                await table.init();
                this.catalog = table;
            })();
        }

        await this.catalogReady;
        return this.catalog!;
    }

    /**
     * 从 catalog 恢复所有已登记知识库的表到内存。
     *
     * 每个知识库是一张独立表，表名由 kbId 派生，无法在启动时靠固定
     * 表名 init 打开，必须先从 catalog 拿到 id 列表再逐个 ensure。
     *
     * 这是二次启动的关键路径：search_inited 已为 true 时 syncSystemKC
     * 不会重跑，若不在 embedding 就绪时恢复，KbRegistry.tables 会为空，
     * 检索侧 has(kbId) 为 false 而静默跳过。
     *
     * 只加载 catalog 中已登记的库，不扫描磁盘；磁盘上目录的新增 /
     * 删除由 syncKnowledgeBases（每次启动）和 upsert / install API 处理。
     *
     * 幂等：ensure 命中内存缓存时零成本；表实际不存在时 init 会自动
     * 创建空表（embedReady 时用 embedSize，否则占位维度），后续
     * syncKnowledgeBase 或 upsert 可正常写入。
     */
    async restore(): Promise<void> {
        const catalog = await this.ensureCatalog();
        const entries = await catalog.listEntries();
        if (entries.length === 0) return;

        let loaded = 0;
        for (const entry of entries) {
            try {
                await this.ensure(entry.id);
                loaded++;
            } catch (error) {
                Logger.warn(
                    `[Search] 恢复知识库 [${entry.id}] 失败，已跳过。`,
                    error,
                );
            }
        }

        Logger.debug(
            `[Search] 知识库表恢复完成: 总计=${entries.length}, 加载=${loaded}。`,
        );
    }

    /**
     * 单库增量同步：读取指定知识库目录，重建该库 chunk 表，
     * 并 upsert 该库在目录表中的单条记录。
     *
     * 不 readdir 根目录、不触碰其它知识库、不做 syncCatalog 全量替换。
     * upsert / install 等单库变更必须走这里。
     */
    async syncKnowledgeBaseFromDir(kbDir: string): Promise<void> {
        const kb = await scanKnowledgeBaseDirectory(kbDir);
        if (!kb) {
            throwPrecondition(
                `[Search] 无法加载知识库目录（meta.json 缺失或非法）: ${kbDir}`,
            );
        }

        const catalog = await this.ensureCatalog();
        await catalog.upsertCatalogEntry({
            id: kb.id,
            name: kb.name,
            description: kb.description,
        });

        await this.syncKnowledgeBase(kb);
    }

    /**
     * 单库增量删除：drop 该库 chunk 表，并删除目录表中的单条记录。
     * 不触发任何全量同步，不影响其它知识库。
     */
    async removeKnowledgeBase(kbId: string): Promise<void> {
        await this.drop(kbId);

        const catalog = await this.ensureCatalog();
        await catalog.deleteCatalogEntry(kbId);
    }

    /**
     * 启动期差量同步：只重建「新增」或「meta 变化」的库，并删除磁盘上
     * 已移除的库。
     *
     * 增量语义：
     *   - 已存在且 name/description 完全一致的库：只 ensure 加载，不重建内容；
     *   - 新增 / meta 变化：upsert 目录项，并重建该库 chunk 表（该库内所有
     *     文件重新切分和 embedding，这是内容变更的必要成本）；
     *   - 磁盘上已删除：删除目录项并 drop 对应 chunk 表。
     *
     * catalog 也改为逐条 upsert / delete，不再全量 syncCatalog，避免对未
     * 变化的知识库目录项重复计算 embedding。
     *
     * 注意：本方法只根据 name/description 判断 meta 变化。库内文件列表或
     * 文件内容变化但 name/description 未变时不会自动重建；这类更新应通过
     * upsert / install 接口触发，或修改描述后重启。
     */
    async syncKnowledgeBases(
        scanned: ScannedKnowledgeBase[],
    ): Promise<void> {
        const catalog = await this.ensureCatalog();
        const existing = await catalog.listEntries();
        const existingById = new Map(existing.map((e) => [e.id, e]));
        const scannedIds = new Set(scanned.map((kb) => kb.id));

        const toUpsert: ScannedKnowledgeBase[] = [];
        for (const kb of scanned) {
            const current = existingById.get(kb.id);
            if (
                !current ||
                current.name !== kb.name ||
                current.description !== kb.description
            ) {
                toUpsert.push(kb);
            }
        }

        const toDelete = existing
            .filter((e) => !scannedIds.has(e.id))
            .map((e) => e.id);

        if (toUpsert.length > 0 || toDelete.length > 0) {
            Logger.debug(
                `[Search] 知识库启动同步: 总计=${scanned.length}, 需新增/更新=${toUpsert.length}, ` +
                `需删除=${toDelete.length}, 跳过=${scanned.length - toUpsert.length}`,
            );
        } else {
            Logger.debug(
                `[Search] 知识库启动同步: 内容无变化，仅加载表（总计=${scanned.length}）。`,
            );
        }

        // 差量同步只决定是否重建内容，不决定是否加载表。
        // 对所有扫描到的库 ensure，保证本方法调用后全部可用。
        for (const kb of scanned) {
            await this.ensure(kb.id);
        }

        // 删除磁盘上已移除的知识库：drop chunk 表 + 删除目录项。
        for (const id of toDelete) {
            await this.removeKnowledgeBase(id);
        }

        // 新增 / meta 变化：增量 upsert 目录项，并重建该库 chunk。
        for (const kb of toUpsert) {
            await catalog.upsertCatalogEntry({
                id: kb.id,
                name: kb.name,
                description: kb.description,
            });
            await this.syncKnowledgeBase(kb);
        }
    }

    /**
     * 单根全量同步。保留供单根初始化使用；
     * 多根场景请先合并扫描结果再调用 syncKnowledgeBases。
     */
    async syncKnowledgeBasesFromDirectory(rootDir: string): Promise<void> {
        const scanned = await scanKnowledgeBaseDirectories(rootDir);
        await this.syncKnowledgeBases(scanned);
    }

    /**
     * 按当前 Embedding 重建目录表。
     *
     * catalog 使用独立 schema（name/description），不能走 KbTable 通用
     * 重建路径，否则 schema 会被 KB chunk schema 覆盖。
     *
     * Embedding 变化时由 GlobalSearchDB.onEmbeddingChanged 单独调用。
     * 这是必要的全量重建：所有向量必须用新模型重算，无法避免。
     */
    async reindexCatalog(): Promise<void> {
        if (!this.host.embedReady) return;

        const catalog = await this.ensureCatalog();
        const rows = await catalog.queryAll();
        if (rows.length === 0) return;

        await catalog.rebuild(rows);

        Logger.debug(
            `[Search] 知识库目录表已按新 Embedding 重建，条目数=${rows.length}。`,
        );
    }

    /**
     * 重建单个已扫描知识库的 chunk 表。
     *
     * 文件读取通过 pMap 并发；建表/换表仍串行，避免在同一个
     * LanceDB Connection 上并发执行 renameTable / dropTable 引发竞争。
     */
    private async syncKnowledgeBase(
        kb: ScannedKnowledgeBase,
    ): Promise<void> {
        const table = await this.ensure(kb.id);

        await withIndexActivity(
            `kb-sync:${kb.id}`,
            {
                phase: "rebuilding",
                message: `正在重建知识库 [${kb.name}]`,
                detail: `文件数 ${kb.files.length}；该库检索在重建期间不可用。`,
            },
            async () => {
                const docsOrNull = await pMap(
                    kb.files,
                    async (file): Promise<KbDocumentInput | null> => {
                        const text = await loadTextFile(file.path);

                        if (!text.trim()) {
                            Logger.warn(
                                `[Search] 知识库 [${kb.id}] 文件为空或读取失败，已忽略: ${file.source}`,
                            );
                            return null;
                        }

                        return {
                            id: `${kb.id}:${file.source}`,
                            text,
                            title: kb.name,
                            source: file.source,
                            metadata: {
                                kbId: kb.id,
                                file: file.source,
                            },
                        };
                    },
                    { concurrency: FILE_CONCURRENCY },
                );

                const docs = docsOrNull.filter(
                    (doc): doc is KbDocumentInput => doc !== null,
                );

                await table.replaceDocuments(docs);
            },
        );

        Logger.debug(
            `[Search] 知识库 [${kb.id}] 已同步，文件数=${kb.files.length}`,
        );
    }

    /**
     * 新建知识库并写入一篇文档。
     *
     * 完成三件事：
     *   1. 在目录表登记 name/description（供 AI 先搜库）
     *   2. 创建对应的 KbTable
     *   3. 调用 KbTable.addDocument 内部切 chunk
     *
     * @returns 新建知识库的 id；后续检索时作为 collection 使用。
     */
    async createKnowledgeBase(input: {
        /** 知识库名称，参与目录检索。 */
        name: string;
        /** 知识库描述，决定 AI 是否会选中它，应写清适用范围。 */
        description: string;
        /**
         * 要写入的文档。
         * 传原文即可，内部会切分；若已切分请改用 get(id).addChunks。
         * id 缺省时自动生成（与知识库 id 关联）。
         */
        document: Omit<KbDocumentInput, "id"> & { id?: string };
    }): Promise<string> {
        const catalog = await this.ensureCatalog();
        const kbId = randomUUID();
        const docId = input.document.id ?? `${kbId}_doc`;

        await catalog.addCatalogEntry({
            id: kbId,
            name: input.name,
            description: input.description,
        });

        const table = await this.ensure(kbId);
        await table.addDocument({
            id: docId,
            text: input.document.text,
            title: input.document.title ?? input.name,
            source: input.document.source,
            metadata: input.document.metadata,
        });

        Logger.debug(
            `[Search] 知识库 [${input.name}] (${kbId}) 已创建，文档 [${docId}] 已切分写入`,
        );
        return kbId;
    }

    /**
     * 按 name/description 检索知识库目录，返回候选知识库。
     *
     * 这是渐进式检索的第一步：先让 AI 选定库，再对该库调用
     * `get(kbId).searchChunks(query)` 检索具体 chunk。
     *
     * @param queryText 自然语言查询，例如“产品规格参数”。
     * @param opts      透传给底层 search，可指定 limit / mode 等。
     */
    async searchKnowledgeBases(
        queryText: string,
        opts: SearchOptions = {},
    ): Promise<KbCatalogRow[]> {
        const catalog = await this.ensureCatalog();
        return catalog.searchCatalog(queryText, opts);
    }

    /** 按 id 获取知识库目录项，不依赖该知识库表是否已加载。 */
    async getCatalogEntry(id: string): Promise<KbCatalogRow | null> {
        const catalog = await this.ensureCatalog();
        return catalog.getById(id);
    }

    /**
     * 全量知识库目录项，按 name/id 稳定排序。
     * 用于 query_all_knowledge 等需要返回稳定名称的场景，不依赖已加载表。
     */
    async listCatalogEntries(): Promise<KbCatalogRow[]> {
        const catalog = await this.ensureCatalog();
        return catalog.listEntries();
    }

    /**
     * 获取知识库目录表（必要时创建）。
     *
     * 全文检索索引重设需要访问 catalog：它虽然有独立 schema，
     * 但与 chunk 表一样依赖 fts_tokenizer 配置。
     */
    async getCatalogTable(): Promise<KbCatalogTable> {
        return this.ensureCatalog();
    }
}
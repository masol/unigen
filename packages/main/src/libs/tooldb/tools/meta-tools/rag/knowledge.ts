// packages/main/src/libs/tooldb/tools/meta-tools/rag/knowledge.ts
import type {
    KbCatalogRow,
    KbChunkRow,
    KbRegistry,
    KbTable,
} from "$libs/searchsrv/index.js";
import Logger from "electron-log/main.js";
import pMap from "p-map";
import {
    CANDIDATE_MULTIPLIER,
    SEARCH_CONCURRENCY,
    getOpenedGlobalSearch,
    getProjectLance,
    parseMetadata,
    rerankCandidates,
    type ChunkOutput,
    type KnowledgeScope,
    type Scope,
} from "./shared.js";

export interface ScopedKbCatalog {
    scope: Scope;
    row: KbCatalogRow;
}

interface ScopedChunk {
    scope: Scope;
    kbId: string;
    kbName: string;
    row: KbChunkRow;
}

export interface FoundKb {
    scope: Scope;
    entry: KbCatalogRow;
    table: KbTable;
}

/**
 * 从 KbRegistry 取回可用表：命中缓存直接返回，未加载则懒加载。
 *
 * - 懒加载是启动期 restore() 之外的防御层：restore 内部对单库 ensure
 *   失败只 warn 跳过，这里再给检索入口一次自愈机会。
 * - ensure 命中内存缓存时零成本；仅在“未加载”时承担 init 开销，
 *   而这部分开销在 restore() 时本来也会发生。
 * - ensure 失败（磁盘损坏、表名冲突等）时 warn 并返回 null，
 *   由调用方决定跳过还是抛出，避免单库异常阻断整个枚举。
 */
async function resolveKbTable(
    registry: KbRegistry,
    id: string,
): Promise<KbTable | null> {
    const cached = registry.tryGet(id);
    if (cached) return cached;

    try {
        return await registry.ensure(id);
    } catch (error) {
        Logger.warn(
            `[ToolDB] 知识库 [${id}] 加载失败，已跳过。`,
            error,
        );
        return null;
    }
}

export async function searchKnowledgeCatalogAcross(
    query: string,
    limit: number,
    scope: KnowledgeScope = "all",
): Promise<ScopedKbCatalog[]> {
    const candidateLimit = Math.max(limit * CANDIDATE_MULTIPLIER, limit);
    const project = scope !== "global" ? await getProjectLance() : null;
    const global = scope !== "project" ? getOpenedGlobalSearch() : null;

    const jobs: Array<() => Promise<ScopedKbCatalog[]>> = [];

    if (project) {
        jobs.push(async () => {
            const rows = await project.search.kb.searchKnowledgeBases(
                query,
                {
                    limit: candidateLimit,
                    disableRerank: true,
                },
            );
            return rows.map((row) => ({ scope: "project" as const, row }));
        });
    }

    if (global) {
        jobs.push(async () => {
            const rows = await global.kb.searchKnowledgeBases(query, {
                limit: candidateLimit,
                disableRerank: true,
            });
            return rows.map((row) => ({ scope: "global" as const, row }));
        });
    }

    if (jobs.length === 0) return [];

    const groups = await pMap(jobs, (job) => job(), {
        concurrency: 2,
    });

    const seen = new Set<string>();
    return groups.flat().filter(({ row }) => {
        const id = String(row.id);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
    });
}

/**
 * 无条件列出全部可用知识库目录（按 project → global 顺序，去重，截断到 limit）。
 * 用于 search_knowledge_bases 的 query 为空场景。
 */
export async function listAllKnowledgeBases(
    limit: number,
    scope: KnowledgeScope = "all",
): Promise<ScopedKbCatalog[]> {
    const project = scope !== "global" ? await getProjectLance() : null;
    const global = scope !== "project" ? getOpenedGlobalSearch() : null;

    const out: ScopedKbCatalog[] = [];
    const seen = new Set<string>();

    const collect = (
        entries: KbCatalogRow[],
        entryScope: Scope,
    ): boolean => {
        for (const row of entries) {
            const id = String(row.id);
            if (seen.has(id)) continue;
            seen.add(id);
            out.push({ scope: entryScope, row });
            if (out.length >= limit) return false;
        }
        return true;
    };

    if (project) {
        if (!collect(await project.search.kb.listCatalogEntries(), "project")) {
            return out;
        }
    }
    if (global) {
        collect(await global.kb.listCatalogEntries(), "global");
    }

    return out;
}

async function findKbById(
    id: string,
    scope: KnowledgeScope = "all",
): Promise<FoundKb | null> {
    if (scope !== "global") {
        const project = await getProjectLance();
        if (project) {
            const entry = await project.search.kb.getCatalogEntry(id);
            if (entry) {
                const table = await resolveKbTable(project.search.kb, id);
                if (!table) {
                    throw new Error(`知识库加载失败: ${id}`);
                }
                return { scope: "project", entry, table };
            }
        }
    }

    if (scope !== "project") {
        const global = getOpenedGlobalSearch();
        if (global) {
            const entry = await global.kb.getCatalogEntry(id);
            if (entry) {
                const table = await resolveKbTable(global.kb, id);
                if (!table) {
                    throw new Error(`知识库加载失败: ${id}`);
                }
                return { scope: "global", entry, table };
            }
        }
    }

    return null;
}

function toChunkOutput(item: ScopedChunk): ChunkOutput {
    return {
        kbId: item.kbId,
        kbName: item.kbName || undefined,
        chunkId: String(item.row.id ?? ""),
        text: String(item.row.text ?? ""),
        title: String(item.row.title ?? ""),
        source: String(item.row.source ?? ""),
        metadata: parseMetadata(item.row.metadata),
        scope: item.scope,
    };
}

export async function queryKnowledgeById(
    id: string,
    query: string,
    limit: number,
    scope: KnowledgeScope = "all",
): Promise<{ kbId: string; scope: Scope; chunks: ChunkOutput[] }> {
    const found = await findKbById(id, scope);
    if (!found) {
        throw new Error(`知识库不存在: ${id}`);
    }

    const candidateLimit = Math.max(limit * CANDIDATE_MULTIPLIER, limit);
    const rows = await found.table.searchChunks(query, {
        limit: candidateLimit,
        disableRerank: true,
    });

    const candidates: ScopedChunk[] = rows.map((row) => ({
        scope: found.scope,
        kbId: found.entry.id,
        kbName: found.entry.name,
        row,
    }));

    const reranked = await rerankCandidates(
        query,
        candidates,
        (item) => String(item.row.text ?? ""),
        limit,
    );

    return {
        kbId: found.entry.id,
        scope: found.scope,
        chunks: reranked.map(toChunkOutput),
    };
}

/**
 * 在指定 id 集合内检索知识库片段。
 *
 * 供 local agent 的固定知识库工具复用；id 不存在或查询失败时跳过该库。
 */
export async function queryKnowledgeByIds(
    ids: readonly string[],
    query: string,
    limit: number,
    scope: KnowledgeScope = "all",
): Promise<ChunkOutput[]> {
    const uniqueIds = [
        ...new Set(ids.map((id) => id.trim()).filter(Boolean)),
    ];
    if (uniqueIds.length === 0) return [];

    const candidateLimit = Math.max(limit * CANDIDATE_MULTIPLIER, limit);

    const groups = await pMap(
        uniqueIds,
        async (id): Promise<ScopedChunk[]> => {
            try {
                const found = await findKbById(id, scope);
                if (!found) {
                    Logger.warn(`[ToolDB] 知识库不存在，已跳过: ${id}`);
                    return [];
                }

                const rows = await found.table.searchChunks(query, {
                    limit: candidateLimit,
                    disableRerank: true,
                });

                return rows.map((row) => ({
                    scope: found.scope,
                    kbId: found.entry.id,
                    kbName: found.entry.name,
                    row,
                }));
            } catch (error) {
                Logger.warn(
                    `[ToolDB] 查询知识库失败，已跳过: ${id}`,
                    error,
                );
                return [];
            }
        },
        { concurrency: SEARCH_CONCURRENCY },
    );

    const candidates = groups.flat();
    const reranked = await rerankCandidates(
        query,
        candidates,
        (item) => String(item.row.text ?? ""),
        limit,
    );

    return reranked.map(toChunkOutput);
}

/**
 * 汇总项目级与全局“可用”的知识库表。
 *
 * 名称来自 KbRegistry.listCatalogEntries()（稳定排序），而不是从已加载表
 * 里猜测。表未加载时先懒加载——启动期 restore() 已覆盖主要路径，这里
 * 是检索入口的防御层：某个库 restore 时失败被跳过，或项目级/全局注册表
 * 未走 restore，仍然可以自愈。懒加载失败的库 warn 并跳过，不阻断其它库。
 */
async function collectKbEntries(
    scope: KnowledgeScope = "all",
): Promise<
    Array<{ scope: Scope; kbId: string; kbName: string; table: KbTable }>
> {
    const project = scope !== "global" ? await getProjectLance() : null;
    const global = scope !== "project" ? getOpenedGlobalSearch() : null;

    const result: Array<{
        scope: Scope;
        kbId: string;
        kbName: string;
        table: KbTable;
    }> = [];

    if (project) {
        const catalog = await project.search.kb.listCatalogEntries();
        for (const entry of catalog) {
            const table = await resolveKbTable(project.search.kb, entry.id);
            if (!table) continue;
            result.push({
                scope: "project",
                kbId: entry.id,
                kbName: entry.name,
                table,
            });
        }
    }

    if (global) {
        const catalog = await global.kb.listCatalogEntries();
        for (const entry of catalog) {
            const table = await resolveKbTable(global.kb, entry.id);
            if (!table) continue;
            result.push({
                scope: "global",
                kbId: entry.id,
                kbName: entry.name,
                table,
            });
        }
    }

    return result;
}

export async function queryAllKnowledge(
    query: string,
    limit: number,
    offset = 0,
    scope: KnowledgeScope = "all",
): Promise<ChunkOutput[]> {
    if (limit <= 0 || offset < 0) return [];

    const entries = await collectKbEntries(scope);
    if (entries.length === 0) return [];

    // 全局分页：每个库至少要召回到 offset + limit，
    // 否则深页 chunk 可能不在任何库的候选集里，导致漏数据。
    const window = offset + limit;
    const candidateLimit = Math.max(
        window * CANDIDATE_MULTIPLIER,
        window,
    );

    const jobs = entries.map(
        ({ scope: entryScope, kbId, kbName, table }) =>
            async (): Promise<ScopedChunk[]> => {
                const rows = await table.searchChunks(query, {
                    limit: candidateLimit,
                    disableRerank: true,
                });
                return rows.map(
                    (row): ScopedChunk => ({
                        scope: entryScope,
                        kbId,
                        kbName,
                        row,
                    }),
                );
            },
    );

    const groups = await pMap(jobs, (job) => job(), {
        concurrency: SEARCH_CONCURRENCY,
    });

    const candidates = groups.flat();
    const reranked = await rerankCandidates(
        query,
        candidates,
        (item) => String(item.row.text ?? ""),
        window,
    );

    return reranked
        .slice(offset, offset + limit)
        .map(toChunkOutput);
}
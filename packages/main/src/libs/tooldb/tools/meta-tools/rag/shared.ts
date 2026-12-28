// packages/main/src/libs/tooldb/tools/meta-tools/rag/shared.ts
// packages/main/src/libs/tooldb/tools/meta-tools/rag/shared.ts
import { LanceDB } from "$libs/project/controllers/lance/index.js";
import { getRunnerContext } from "$libs/project/controllers/tls.js";
import {
    getGlobalRerankService,
    getGlobalSearchDB,
} from "$libs/searchsrv/index.js";
import Logger from "electron-log/main.js";

export type Scope = "project" | "global";

export type KnowledgeScope = Scope | "all";

/** 检索返回的统一 chunk 结构，供 query_* 族工具和 local agent 复用。 */
export interface ChunkOutput {
    kbId: string;
    kbName?: string;
    chunkId: string;
    text: string;
    title: string;
    source: string;
    metadata?: unknown;
    scope?: Scope;
}

export const DEFAULT_LIMIT = 8;
export const CANDIDATE_MULTIPLIER = 3;
/** query_knowledge / query_all_knowledge 在单库/多库 pMap 中的并发上限。 */
export const SEARCH_CONCURRENCY = 4;

export function parseMetadata(raw: unknown): Record<string, unknown> {
    if (typeof raw !== "string" || !raw) return {};

    try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === "object"
            ? (parsed as Record<string, unknown>)
            : {};
    } catch {
        return {};
    }
}

export async function getProjectLance(): Promise<LanceDB | null> {
    try {
        const ctx = getRunnerContext();
        const lance = LanceDB.ensure(ctx.prj);
        if (!lance.opened) {
            await lance.open();
        }
        return lance.opened ? lance : null;
    } catch (error) {
        Logger.warn(
            "[ToolDB] 获取项目级 LanceDB 失败，已跳过项目级检索。",
            error,
        );
        return null;
    }
}

export function getOpenedGlobalSearch() {
    const db = getGlobalSearchDB();
    return db.opened ? db : null;
}

export async function rerankCandidates<T>(
    query: string,
    items: T[],
    getText: (item: T) => string,
    limit: number,
): Promise<T[]> {
    const fallback = (): T[] => items.slice(0, limit);

    if (items.length === 0) return [];
    if (items.length === 1) return fallback();

    const service = getGlobalRerankService();

    let enabled = false;
    try {
        enabled = await service.isEnabled();
    } catch (error) {
        Logger.warn(
            "[ToolDB] Rerank 检查失败，本次使用未重排结果。",
            error,
        );
    }

    if (!enabled) return fallback();

    const documents = items.map((item) => getText(item));
    if (documents.some((text) => text.length === 0)) return fallback();

    try {
        const result = await service.rerank(query, documents, {
            topN: limit,
        });

        const ranked: T[] = [];
        for (const r of result.ranking) {
            const item = items[r.originalIndex];
            if (!item) continue;
            ranked.push(item);
            if (ranked.length >= limit) break;
        }

        return ranked.length > 0 ? ranked : fallback();
    } catch (error) {
        Logger.warn(
            "[ToolDB] Rerank 失败，本次使用未重排结果。",
            error,
        );
        return fallback();
    }
}
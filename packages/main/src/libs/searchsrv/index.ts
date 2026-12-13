import type { TaskWarning } from "$libs/utils/task-progress.js";
import {
    complete,
    fail,
    report,
} from "$libs/utils/task-progress.js";
import type { GlobalEmbeddingService } from "./global-embedding-service.js";
import { getGlobalEmbeddingService as getEmbeddingService } from "./global-embedding-service.js";
import type { GlobalRerankService } from "./global-rerank-service.js";
import { getGlobalRerankService as getRerankService } from "./global-rerank-service.js";
import {
    getGlobalSearchDB as getSearchDB,
    GlobalSearchDB,
} from "./global-search-db.js";
import {
    withIndexActivity
} from "./index-status.js";
import {
    getJiebaTokenizerDir,
    refreshJiebaTokenizerAvailability,
} from "./lance-runtime.js";
import { resolveFtsTokenizer } from "./schema.js";
import {
    FTS_REINDEX_TASK_ID,
} from "./task-ids.js";

export { GlobalEmbeddingService } from "./global-embedding-service.js";
export { GlobalRerankService } from "./global-rerank-service.js";
export { GlobalSearchDB } from "./global-search-db.js";
export { SearchDbBase } from "./search-db-base.js";
export { SearchTableBase } from "./search-table-base.js";
export { KbRegistry } from "./tables/kb-registry.js";
export { KbTable } from "./tables/kb-table.js";
export { SkillTable } from "./tables/skill-table.js";
export {
    extractServerId, parseToolMetadata, ToolTable
} from "./tables/tool-table.js";

export {
    EMBEDDING_REINDEX_TASK_ID,
    FTS_REINDEX_TASK_ID
} from "./task-ids.js";

export {
    SKILL_BODY_META_KEY,
    SKILL_DIR_META_KEY,
    ZERO_VECTOR_META_KEY
} from "./metadata-keys.js";

export {
    TOOL_NO_SERVER_ID,
    TOOL_SERVER_ID_FIELD
} from "./schema.js";

export type {
    SearchMode,
    SearchOptions,
    SearchRow
} from "./types.js";

export type {
    EmbeddingFailure, EmbeddingState, EmbeddingStatus, EmbedSwitchPayload
} from "./embedding/embedding-manager.js";

export type {
    RerankFailure,
    RerankState,
    RerankStatus
} from "./rerank/rerank-manager.js";

export type {
    EmbeddingReindexProgress,
    EmbeddingReindexProgressReporter
} from "./search-db-base.js";

export type { KbCatalogRow } from "./tables/kb-catalog-table.js";
export type {
    KbChunkInput,
    KbChunkRow,
    KbDocumentInput
} from "./tables/kb-table.js";
export type { SkillInput, SkillRow } from "./tables/skill-table.js";
export type {
    ToolInput,
    ToolListOptions,
    ToolRow,
    ToolScope
} from "./tables/tool-table.js";

export function getGlobalSearchDB(): GlobalSearchDB {
    return getSearchDB();
}

export function getGlobalEmbeddingService(): GlobalEmbeddingService {
    return getEmbeddingService();
}

export function getGlobalRerankService(): GlobalRerankService {
    return getRerankService();
}

export async function openGlobalSearch(): Promise<GlobalSearchDB> {
    const db = getSearchDB();
    await db.open();
    return db;
}

/**
 * FTS 重建任务锁的跨模块句柄。
 *
 * 通过 `Symbol.for` + `globalThis` 持有：多个模块副本（tree-shake 分离 /
 * 多次打包 / 热更残留）共享同一把锁，避免并发触发多次整库重建。
 *
 * 状态用一个对象包住 Promise，便于将来扩展（例如记录触发原因）。
 */
const FTS_REINDEX_STATE_KEY = Symbol.for(
    "unigen.singleton.searchsrv.ftsReindex",
);

interface FtsReindexState {
    pending: Promise<void> | null;
}

function getFtsReindexState(): FtsReindexState {
    const g = globalThis as unknown as Record<
        symbol,
        FtsReindexState | undefined
    >;
    return (g[FTS_REINDEX_STATE_KEY] ??= { pending: null });
}

/**
 * 全文检索索引重设任务的稳定 id。
 *
 * 任务 id 定义见 ./task-ids.ts。
 */
export function recreateFtsIndexes(): Promise<void> {
    const state = getFtsReindexState();
    if (!state.pending) {
        state.pending = runFtsReindex().finally(() => {
            state.pending = null;
        });
    }
    return state.pending;
}

async function runFtsReindex(): Promise<void> {
    await withIndexActivity(
        "fts-reindex",
        {
            phase: "rebuilding",
            message: "正在重建全文检索索引",
            detail: "切换分词策略后需要重建所有表的 FTS 索引；期间检索结果可能不完整。",
        },
        runFtsReindexInternal,
    );
}

async function runFtsReindexInternal(): Promise<void> {
    report(
        FTS_REINDEX_TASK_ID,
        "prepare",
        "正在检查全文检索分词配置…",
        0,
    );

    // 允许运行期间安装 / 更新 Jieba 模型后立即生效。
    await refreshJiebaTokenizerAvailability();

    let db: GlobalSearchDB;
    try {
        db = await openGlobalSearch();
        if (!db.opened) {
            throw new Error("[Search] 检索数据库未打开。");
        }
    } catch (error) {
        fail(
            FTS_REINDEX_TASK_ID,
            "打开检索数据库失败，无法重建全文检索索引。",
            formatError(error),
        );
        throw error;
    }

    const tokenizer = resolveFtsTokenizer();
    const warnings: TaskWarning[] = [];

    if (tokenizer.degraded) {
        warnings.push({
            id: "search.fts-reindex.jieba-unavailable",
            level: "warn",
            code: "fts.jieba.unavailable",
            message:
                `未找到 Jieba 分词模型（${getJiebaTokenizerDir()}），` +
                `本次重建请求使用 ${tokenizer.effective} 分词。`,
            timestamp: Date.now(),
        });
    }

    if (warnings.length > 0) {
        report(
            FTS_REINDEX_TASK_ID,
            "rebuild",
            "正在重建全文检索索引…",
            0,
            warnings,
        );
    }

    let failures: Array<{ table: string; error: unknown }>;
    try {
        failures = await db.recreateFtsIndexes(({ name, index, total }) => {
            const percent =
                total === 0
                    ? 0
                    : Math.round((index / total) * 100);
            report(
                FTS_REINDEX_TASK_ID,
                "rebuild",
                `正在重建全文检索索引：${name}（${index + 1}/${total}）`,
                percent,
            );
        });
    } catch (error) {
        fail(
            FTS_REINDEX_TASK_ID,
            "重建全文检索索引失败。",
            formatError(error),
        );
        throw error;
    }

    if (failures.length > 0) {
        const message = `全文检索索引重建完成，但有 ${failures.length} 张表失败。`;
        const detail = failures
            .map((item) => `${item.table}: ${formatError(item.error)}`)
            .join("\n");

        fail(FTS_REINDEX_TASK_ID, message, detail);
        throw new Error(`${message}\n${detail}`);
    }

    complete(
        FTS_REINDEX_TASK_ID,
        `全文检索索引已重建（请求策略：${tokenizer.effective}）。`,
        warnings,
    );
}

function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export { withIndexActivity } from "./index-status.js";
export { MCP_CATALOG_TABLE } from "./schema.js";
export { McpCatalogTable } from "./tables/mcp-catalog-table.js";
export type {
    McpCatalogInput,
    McpCatalogRow,
    McpCatalogSummary
} from "./tables/mcp-catalog-table.js";


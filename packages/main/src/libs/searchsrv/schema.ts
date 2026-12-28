// schema.ts
import { configService } from "$libs/store/index.js";
import type { FtsTokenizer } from "$types/appconfig.js";
import {
    Field,
    FixedSizeList,
    Float32,
    Schema,
    Utf8,
} from "apache-arrow";
import Logger from "electron-log/main.js";
import { isJiebaTokenizerAvailable, type LanceRuntime } from "./lance-runtime.js";

export const TOOL_TABLE = "tool";
export const SKILL_TABLE = "skill";
export const KB_PREFIX = "kb_";
export const KB_CATALOG_TABLE = "kb_catalog";

/**
 * MCP catalog 检索表。
 *
 * 与 kb_catalog 的设计一致：只索引 name + description 决定“是否命中”，
 * 完整 CatalogEntry 作为 metadata 保存，命中后由 `mcp/catalog/store.ts`
 * 反序列化回 CatalogEntry，供 `ensure` / UI 使用。
 */
export const MCP_CATALOG_TABLE = "mcp_catalog";

/**
 * Prolog clause 检索表。
 *
 * 与其他表不同，prolog 采用**一张共享表 + instance_id 过滤**：
 *  - 单 instance 规模小（千到万级 clause）；
 *  - 避免每 instance 一张表带来的动态表管理复杂度（对比 KbRegistry）；
 *  - `WHERE instance_id = ?` + btree 索引（与 tool 的 server_id 模式同构）。
 */
export const PROLOG_TABLE = "prolog_clause";

/**
 * tool 表上 "所属 MCP server" 的列名。
 *
 * 非 MCP 工具（builtin / 其它）使用 `TOOL_NO_SERVER_ID`（空串）占位。
 * 列 + btree 索引后，`WHERE server_id = ?` 走索引；空串表示"不属于任何
 * serverId"，与某个真实 serverId 恰好叫 "builtin" 的 MCP 区分干净。
 */
export const TOOL_SERVER_ID_FIELD = "server_id";
export const TOOL_NO_SERVER_ID = "";

function vectorField(vecSize: number): Field {
    return new Field(
        "vector",
        new FixedSizeList(vecSize, new Field("item", new Float32(), false)),
        false,
    );
}

export function getToolSchema(vecSize: number): Schema {
    return new Schema([
        new Field("id", new Utf8(), false),
        vectorField(vecSize),
        new Field("name", new Utf8(), false),
        new Field("description", new Utf8(), false),
        new Field("text", new Utf8(), false),
        new Field("metadata", new Utf8(), false),
        new Field("created_at", new Utf8(), false),
        new Field("updated_at", new Utf8(), false),
        // 追加在末尾：与 LanceDB addColumns 追加语义一致，
        // 避免旧表迁移路径与新表创建路径产生不同的物理列序。
        new Field(TOOL_SERVER_ID_FIELD, new Utf8(), false),
    ]);
}

export function getSkillSchema(vecSize: number): Schema {
    return new Schema([
        new Field("id", new Utf8(), false),
        vectorField(vecSize),
        new Field("name", new Utf8(), false),
        new Field("description", new Utf8(), false),
        new Field("path", new Utf8(), false),
        new Field("text", new Utf8(), false),
        new Field("metadata", new Utf8(), false),
        new Field("created_at", new Utf8(), false),
        new Field("updated_at", new Utf8(), false),
    ]);
}

export function getKbSchema(vecSize: number): Schema {
    return new Schema([
        new Field("id", new Utf8(), false),
        vectorField(vecSize),
        new Field("text", new Utf8(), false),
        new Field("title", new Utf8(), false),
        new Field("source", new Utf8(), false),
        new Field("metadata", new Utf8(), false),
        new Field("created_at", new Utf8(), false),
        new Field("updated_at", new Utf8(), false),
    ]);
}

/** 知识库目录：AI 先搜 name/description 决定读哪个库 */
export function getKbCatalogSchema(vecSize: number): Schema {
    return new Schema([
        new Field("id", new Utf8(), false),
        vectorField(vecSize),
        new Field("name", new Utf8(), false),
        new Field("description", new Utf8(), false),
        new Field("text", new Utf8(), false),
        new Field("created_at", new Utf8(), false),
        new Field("updated_at", new Utf8(), false),
    ]);
}

/** MCP catalog 检索表：name/description 参与召回；metadata 保存完整 CatalogEntry。 */
export function getMcpCatalogSchema(vecSize: number): Schema {
    return new Schema([
        new Field("id", new Utf8(), false),
        vectorField(vecSize),
        new Field("name", new Utf8(), false),
        new Field("description", new Utf8(), false),
        new Field("text", new Utf8(), false),
        new Field("metadata", new Utf8(), false),
        new Field("created_at", new Utf8(), false),
        new Field("updated_at", new Utf8(), false),
    ]);
}

/**
 * Prolog clause 检索表 schema。
 *
 * 语义：
 *  - `id` / `instance_id`：定位（id 是 sha1 hashed，跨 instance 唯一）；
 *  - `head` / `predicate` / `kind` / `body`：结构化字段（支持按谓词/前缀
 *    过滤；`body` fact 用空串占位，rule 为规则体）；
 *  - `text`：description + head + body 线性化（仅用于 embedding / FTS）；
 *  - `metadata`：JSON（description / rationale / meta），命中后解包给调用方；
 *  - `created_at` / `updated_at`：审计时间戳。
 */
export function getPrologSchema(vecSize: number): Schema {
    return new Schema([
        new Field("id", new Utf8(), false),
        vectorField(vecSize),
        new Field("instance_id", new Utf8(), false),
        new Field("head", new Utf8(), false),
        new Field("predicate", new Utf8(), false),
        new Field("kind", new Utf8(), false),
        new Field("body", new Utf8(), false),
        new Field("text", new Utf8(), false),
        new Field("metadata", new Utf8(), false),
        new Field("created_at", new Utf8(), false),
        new Field("updated_at", new Utf8(), false),
    ]);
}

export type FtsConfig = ReturnType<LanceRuntime["Index"]["fts"]>;

export interface FtsTokenizerInfo {
    /** 用户配置中请求的分词策略。 */
    requested: FtsTokenizer;
    /** 实际将要使用的分词策略；若 jieba 模型不可用，会回退为 icu。 */
    effective: FtsTokenizer;
    /** 是否发生了自动回退。 */
    degraded: boolean;
}

function readRequestedFtsTokenizer(): FtsTokenizer {
    const raw = configService().get("fts_tokenizer");

    if (raw === "jieba" || raw === "icu" || raw === "simple") {
        return raw;
    }

    // 兼容旧配置 / schema 未加载时的兜底。
    return "jieba";
}

/**
 * 解析当前 FTS 分词策略。
 *
 * 注意：`isJiebaTokenizerAvailable()` 依赖 `getLanceRuntime()` 的探测结果。
 * 在检索库真正 open 之前调用时可能暂时返回 false；上层应在数据库 open
 * 之后调用本函数，或在任务入口先调用 `refreshJiebaTokenizerAvailability()`。
 */
export function resolveFtsTokenizer(): FtsTokenizerInfo {
    const requested = readRequestedFtsTokenizer();

    if (requested === "jieba" && !isJiebaTokenizerAvailable()) {
        return {
            requested,
            effective: "icu",
            degraded: true,
        };
    }

    return {
        requested,
        effective: requested,
        degraded: false,
    };
}

export function createFtsConfig(lance: LanceRuntime): FtsConfig {
    const Index = lance.Index as unknown as {
        fts(opts?: Record<string, unknown>): FtsConfig;
    };

    const { effective } = resolveFtsTokenizer();

    if (effective === "jieba") {
        try {
            return Index.fts({ baseTokenizer: "jieba/default" });
        } catch (error) {
            Logger.warn(
                "[Search] Jieba tokenizer 加载失败，降级为 icu。",
                error,
            );
        }
    }

    // 用户请求 icu，或 jieba 创建失败后的回退路径。
    if (effective === "jieba" || effective === "icu") {
        try {
            return Index.fts({ baseTokenizer: "icu" });
        } catch (error) {
            Logger.warn(
                "[Search] ICU tokenizer 不可用，降级为 simple。中文全文检索召回将显著下降，请检查 LanceDB 版本或运行时环境。",
                error,
            );
        }
    }

    try {
        return Index.fts({ baseTokenizer: "simple" });
    } catch (error) {
        Logger.warn(
            "[Search] simple tokenizer 配置不可用，使用 LanceDB 默认分词配置。",
            error,
        );
    }

    return Index.fts();
}
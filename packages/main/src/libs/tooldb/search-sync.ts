// packages/main/src/libs/tooldb/search-sync.ts
import { getGlobalSearchDB, type ToolRow } from "$libs/searchsrv/index.js";
import { throwPrecondition } from "$libs/utils/err.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import { diffToolRows } from "./tool-row-diff.js";
import { isMetaToolId } from "./tools/meta-tools/registry.js";

/** 单次分页拉取数量；builtin 工具通常几十个，500 足够一轮读完。 */
const BUILTIN_PAGE_SIZE = 500;

export interface SyncToolsOptions {
    /**
     * 是否清理"库中存在但当前内存 registry 中没有"的 builtin 行。
     *
     * **默认 false**。这是修复时序竞争的关键：
     *
     *   启动链上有部分 builtin 工具是**异步注册**的（典型是 coderuntime
     *   通过 `void appLife.coderuntime.init()` 在 fire-and-forget 中 register
     *   `run_node` / `run_python` / `run_ffmpeg` / `probe_media`）。
     *   `syncToolsToSearchDB()` 执行时它们可能尚未进入内存 registry，
     *   `listBuiltinTools()` 因此**不具备"全集"语义**。
     *
     *   若此时按"不在内存即陈旧"的口径删除它们的库行：
     *     1. sync 删掉它们；
     *     2. coderuntime 完成注册 → `#syncBuiltinToDbIfOpened` → `getById`
     *        返回 null → 判为"首次写入" → 触发一次无谓的 embedding；
     *     3. 下次启动重复 1~2，每次启动都重算 3~4 次 embedding。
     *
     *   这是实际观测到的现象（日志中 `[Search] 追加写入 ... requestedEmbedding=true`
     *   每次启动都会出现 3~4 次）。
     *
     * 不删除的代价：
     *   - 若某个 builtin 工具真的被代码移除，其库行会残留；
     *   - 但 `searchTools` 命中它会因 `getToolMeta` 返回 null 而被跳过
     *     （见 `GlobalToolDB.searchTools` 中的 `if (!meta || isMetaToolId(...)) continue;`），
     *     功能零影响，仅是极少量的数据冗余。
     *
     * 传 true 时：
     *   - 调用方**必须保证**所有会 register 的 builtin（含 coderuntime 等异步组件）
     *     都已完成注册，否则会把"尚未注册"的工具误删；
     *   - 适用场景：显式的运维清理 / 版本升级后的全量重建 / 单元测试。
     */
    prune?: boolean;
}

/**
 * 将当前 GlobalToolDB 中的 builtin 工具元数据**增量**同步到 searchsrv 的 tool 表。
 *
 * 增量语义（三层）：
 *   1. 只影响 metadata.source === "builtin" 的行（用 id 前缀 `builtin::` 过滤）；
 *   2. 现存 builtin 行按 id diff：
 *      - 目标有、DB 无 → upsert
 *      - 目标有、DB 有且**内容未变**（name + description） → 跳过（避免无谓 embedding）
 *      - 目标有、DB 有但内容已变 → upsert
 *      - 目标无、DB 有 → **默认保留**；仅当 `options.prune === true` 时删除
 *   3. MCP 行完全不受影响（不会再被 replaceAll 误清）。
 *
 * 为什么"内容未变则跳过"：
 *   - `upsertTools` 会重新计算 embedding，即使 name / description 完全一致；
 *   - 每次启动都会调用本函数；若不做内容 diff，每次启动都会对所有 builtin
 *     工具重算 embedding —— 既浪费 CPU，也浪费对 embedding 服务的调用配额。
 *
 * 为什么"默认不删除"：
 *   - 启动期存在异步注册的 builtin（coderuntime 是典型），
 *     `listBuiltinTools()` 不具备"全集"语义；
 *   - 详细论证见 `SyncToolsOptions.prune` 的文档。
 *
 * 调用时机：
 * - 系统初始化时，在 globalToolDB.init() 且 searchsrv open 之后调用一次；
 * - builtin 工具运行期 register/unregister 后，由外部按需再次调用。
 *
 * 注意：
 * - 不再使用 `syncTools`（全量 replaceAll），因为它会清空未提供的 MCP 行；
 * - 使用 `listBuiltinTools()` 而不是 `searchTools("")`：首次启动时 searchsrv 为空，
 *   必须能同步枚举内存 builtin；
 * - 所有 meta 工具都不入检索表，避免搜索结果自指。
 */
export async function syncToolsToSearchDB(
    options: SyncToolsOptions = {},
): Promise<void> {
    const { prune = false } = options;

    const db = getGlobalSearchDB();
    if (!db.opened) {
        throwPrecondition("[ToolDB] 检索库未打开，无法同步工具。");
    }

    const targetRows = appLife.globalToolDB
        .listBuiltinTools()
        .filter((meta) => !isMetaToolId(meta.id))
        .map((meta) => ({
            // tool 表的 id 列存全局唯一 id（builtin::xxx）
            id: meta.id,
            name: meta.name,
            description: meta.description,
            metadata: {
                llmName: meta.llmName,
                source: meta.source,
                ...(meta.serverId ? { serverId: meta.serverId } : {}),
            },
        }));

    // 枚举现存 builtin 行：分页扫描，跳过非 builtin 行。
    // 使用 listTools 而非 queryAll：后者会把 vector 列整列取回，
    // 在工具数稍多时是无谓的 IO 与内存开销。
    const existingRows: ToolRow[] = [];
    for (let offset = 0; ; offset += BUILTIN_PAGE_SIZE) {
        const chunk = await db.tool.listTools({
            limit: BUILTIN_PAGE_SIZE,
            offset,
        });
        for (const row of chunk) {
            if (String(row.id).startsWith("builtin::")) {
                existingRows.push(row);
            }
        }
        if (chunk.length < BUILTIN_PAGE_SIZE) break;
    }

    const { upserts, toDelete, skipped } = diffToolRows(
        existingRows,
        targetRows,
    );

    // 先 upsert 目标，再删陈旧——中途失败至少有最新数据可用。
    if (upserts.length > 0) {
        await db.tool.upsertTools(upserts);
    }

    if (prune && toDelete.length > 0) {
        await db.tool.deleteTools(toDelete);
    }

    // 详细日志：把 skipped / retained 的含义显式写出，便于运维排查。
    // - skipped：内存中已存在且内容未变（依赖 isToolRowUnchanged），
    //   表示本次没有触发 embedding；
    // - retained：库中存在但内存中缺失。默认策略下**保留**，
    //   可能是异步组件（如 coderuntime）尚未完成 register 的正常情况。
    const retainedCount = prune ? 0 : toDelete.length;
    const deleteSummary = prune
        ? `删除 ${toDelete.length}`
        : `保留 ${retainedCount}（内存中暂未注册，可能是异步组件；如需清理请传 { prune: true }）`;

    Logger.debug(
        `[ToolDB] builtin 工具同步完成：` +
        `upsert ${upserts.length}，跳过未变 ${skipped}，` +
        `${deleteSummary}（MCP 行未受影响）。`,
    );
}
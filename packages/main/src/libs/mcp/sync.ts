// packages/main/src/libs/mcp/sync.ts
//
// MCP 工具同步编排层（`$libs/mcp-sync` 的落地实现）。
//
// ── 层间依赖（重要）───────────────────────────────────────────
//
//   本文件静态依赖：
//     - 类型：`./api.js`（McpRouteService）、`./type.js`（配置/描述符）、
//             `$libs/tooldb/globaltooldb.js`（ToolDBService，type-only）；
//     - 运行时：`appLife`、`electron-log`。
//
//   刻意**不**静态 import `$libs/mcp/index.js`：
//     - `mcp/index.js` 会 import `route.js`；
//     - 而 `route.ts` 需要动态 `import("./sync.js")` 暴露 `syncAllTools()`；
//     - 两者叠加会形成 `route → sync → mcp/index → route` 的运行时循环；
//     - 通过"sync 直连 `api.ts` / `type.ts`"，反向依赖彻底消失，
//       `route.syncAllTools` 的动态 import 天然安全。
//
// ── 启动期语义 ────────────────────────────────────────────────
//
//   `bootMcpTools` 在启动期做如下动作：
//     1. `mcp.init(servers)` —— 加载配置到连接池（不连接）；
//     2. 清理 tooldb 中「配置已删除 / 禁用」server 的元数据；
//     3. **只对元数据缺失的 enabled server** 逐个连接并同步（"补齐缺口"）。
//
//   为什么"只连缺失的"而不"全量连接"：
//     - 全量连接会拖慢启动、放大服务器压力、触发闲置连接；
//     - 只连缺失的 server，最多补齐到"上次退出时的状态"。
//
//   主力同步时机：
//     - **配置写入**：`applyMcpChanges(changes.changed)`；
//     - **首次 ensure**：`ensure.ts` 内 `syncToToolDB`；
//     - **用户修复**：`syncAllMcpTools(...)` / `syncAllMcpToolsFromConfig(...)`。

import type { ToolDBService } from "$libs/tooldb/globaltooldb.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import type { McpRouteService } from "./api.js";
import type {
    McpServerConfig,
    SetServersResult,
} from "./type.js";

export interface SyncMcpToolsResult {
    failed: string[];
}

// ─────────────────────────────────────────────────────────────
// 并发去重：以 serverId 为粒度合并"discover + replace"的落地调用
// ─────────────────────────────────────────────────────────────
//
// 背景：
//   `ensureMcpServer` 场景 3 的 fire-and-forget sync 与 `bootMcpTools`
//   的 missing 补齐可能在 PAC 场景下几乎同时触发（同一次
//   `pac.loadMcpServerToolsBulk` 流程内），导致 `replaceMcpServerTools`
//   在同一 server 上重复执行 —— 日志表现为连续多次
//   "[ToolDB] MCP [<id>] 已替换元数据：upsert N，删除 M"。
//
// 方案：
//   - **in-flight 期间**，同一 serverId 的后续调用共享同一个 Promise，
//     只执行一次 discover + replace；
//   - **完成后**释放锁，下一个非并发调用会重新执行
//     （不缓存"已完成"状态，避免 config 变更后错误地"跳过"）；
//   - 锁粒度为 `(tooldb, serverId)`，不同 tooldb 的目标实例互不影响。
//
// 状态存储约定（**重要**）：
//   用 `Symbol.for + globalThis` 而非模块级变量。
//
//   如果打包产出多份模块实例（CJS/ESM 双格式、code-splitting 混乱、
//   静态 import 与动态 import 被拆为两个 chunk），模块级变量会变成
//   两份独立 Map，"in-flight 去重"随之失效 —— 这正是项目已知的
//   tree-shake / multi-instance 陷阱。
//
//   项目既有约定（`projectManager` 等）是通过 `Symbol.for` + `globalThis`
//   跨模块实例共享状态。本文件沿用同一技巧，确保去重表在任意打包形态
//   下都是单例。
//
//   额外用 `WeakMap<tooldb, ...>` 作为外层：
//     - 单例场景下等价（`appLife.globalToolDB` 始终返回同一引用 → 命中）；
//     - 未来若有多 tooldb 实例并存（测试 / 插件），不同实例的 serverId
//       相互隔离，不会误合并同名 serverId；
//     - `WeakMap` 的弱引用使 tooldb 被 GC 后条目不滞留。

const INFLIGHT_SYNC_SYMBOL = Symbol.for("unigen.mcp.sync.inflight");

type InflightByDB = WeakMap<ToolDBService, Map<string, Promise<void>>>;

function getInflightRoot(): InflightByDB {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    return (g[INFLIGHT_SYNC_SYMBOL] ??= new WeakMap()) as InflightByDB;
}

function getInflightMap(tooldb: ToolDBService): Map<string, Promise<void>> {
    const root = getInflightRoot();
    let map = root.get(tooldb);
    if (!map) {
        map = new Map();
        root.set(tooldb, map);
    }
    return map;
}

/**
 * 一次「discover + replace」的合并入口。
 *
 * - 同一 `(tooldb, serverId)` 在 in-flight 期间只执行一次；
 * - 后续并发调用 await 同一个 Promise（共享成功 / 失败结果）；
 * - 失败 / 成功后释放锁，下一次非并发调用恢复到独立执行。
 */
export async function syncServerToToolDb(
    mcp: McpRouteService,
    tooldb: ToolDBService,
    serverId: string,
): Promise<void> {
    const inflight = getInflightMap(tooldb);
    const existing = inflight.get(serverId);
    if (existing) {
        await existing;
        return;
    }

    const promise = (async () => {
        try {
            const descriptors = await mcp.discoverTools(serverId);
            await tooldb.replaceMcpServerTools(serverId, descriptors);
        } finally {
            // 必须在 promise 内部 finally 里删除：即便 discover / replace
            // 抛错，也要释放锁，避免后续调用永远卡在 inflight。
            inflight.delete(serverId);
        }
    })();
    inflight.set(serverId, promise);
    await promise;
}

// ─────────────────────────────────────────────────────────────
// 底层原语
// ─────────────────────────────────────────────────────────────

/** 遍历 serverIds，逐个 discover + 注册到 tooldb。失败隔离。 */
export async function syncMcpToolsToToolDB(
    mcp: McpRouteService,
    tooldb: ToolDBService,
    serverIds: readonly string[],
): Promise<SyncMcpToolsResult> {
    const failed: string[] = [];
    for (const id of serverIds) {
        try {
            await syncServerToToolDb(mcp, tooldb, id);
        } catch (e) {
            failed.push(id);
            Logger.error(`[MCP-Sync] [${id}] 同步工具失败:`, e);
        }
    }
    return { failed };
}

/** 从 tooldb 移除若干 server 的全部工具（内存 + 持久化）。 */
export async function removeMcpToolsFromToolDB(
    tooldb: ToolDBService,
    serverIds: readonly string[],
): Promise<void> {
    for (const id of serverIds) {
        try {
            await tooldb.removeMcpServerTools(id);
        } catch (e) {
            Logger.error(`[MCP-Sync] [${id}] 移除工具失败:`, e);
        }
    }
}

// ─────────────────────────────────────────────────────────────
// 启动期：初始化 + 只补齐缺失元数据
// ─────────────────────────────────────────────────────────────

/**
 * 启动期入口：初始化 + **只补齐缺失元数据**。
 *
 * 具体动作：
 *   1. `mcp.init(servers)` 加载配置到连接池（只维护配置表，不连接）；
 *   2. 清理 tooldb 中配置已删除 / 禁用的 server 元数据；
 *   3. 对「配置 enabled 但 tooldb 无元数据」的 server 逐个
 *      discover + `replaceMcpServerTools`（失败隔离）。
 *
 * 设计取舍：
 *   - "只要元数据存在，就认为它是正确的"——不主动重复连接/对比；
 *   - 缺失才补：覆盖 tooldb 被清空、上次同步中断、升级 / 换机器等场景；
 *   - 与 `syncAllMcpTools()` 互补：后者是全量重建（用户主动修复），
 *     本函数是启动期"仅补缺口"，不影响已有记录。
 */
export async function bootMcpTools(
    mcp: McpRouteService,
    tooldb: ToolDBService,
    servers: readonly McpServerConfig[],
): Promise<void> {
    await mcp.init([...servers]);

    const persisted = await tooldb.listMcpServerStates();
    const enabledIds = new Set(
        servers
            .filter((s) => s.enabled !== false)
            .map((s) => s.id),
    );

    // 1) 清理"配置已删除 / 禁用"的 server 元数据。
    const removed = [...persisted.keys()].filter(
        (id) => !enabledIds.has(id),
    );
    if (removed.length > 0) {
        await removeMcpToolsFromToolDB(tooldb, removed);
    }

    // 2) 检测"配置有、tooldb 无"的不一致 → 只对缺失的 server 尝试连接同步。
    //
    // 注意：`ensureMcpServer` 场景 3 可能在同一时刻 fire-and-forget 地做
    // 同一件事；`syncMcpToolsToToolDB` 内部通过 `syncServerToToolDb` 的
    // inflight 去重把这种并发合并成一次 execute，避免无谓 IO。
    const missing = [...enabledIds].filter((id) => !persisted.has(id));
    if (missing.length > 0) {
        Logger.info(
            `[MCP-Sync] 检测到 ${missing.length} 个 MCP server 的工具元数据缺失: ` +
            `[${missing.join(", ")}]，尝试连接并同步。`,
        );
        const { failed } = await syncMcpToolsToToolDB(mcp, tooldb, missing);
        if (failed.length === 0) {
            Logger.info(
                `[MCP-Sync] ${missing.length} 个缺失元数据已补齐。`,
            );
        } else {
            Logger.warn(
                `[MCP-Sync] ${failed.length}/${missing.length} 个 MCP server ` +
                `同步失败: [${failed.join(", ")}]。` +
                `如工具检索不到，请调用 mcpRoute.syncAllTools() 主动修复。`,
            );
        }
    }
}

// ─────────────────────────────────────────────────────────────
// 全量同步：用户主动修复渠道
// ─────────────────────────────────────────────────────────────

/**
 * 以给定 servers 为准，全量重建 tooldb 的 MCP 工具目录。
 *
 * 语义：
 *   - 清理 tooldb 中配置已删除 / 禁用的 server 元数据；
 *   - 对全部 enabled server 逐个 discover + `replaceMcpServerTools`；
 *   - 失败隔离（单个 server 失败不影响其余），返回 `{ failed }`。
 *
 * 与 `applyMcpChanges` 的差异：
 *   - `applyMcpChanges` 只处理 diff（changed / removed），是**配置变更**
 *     路径的常规同步；
 *   - `syncAllMcpTools` 忽略 diff，**全量重建**（幂等），用于修复
 *     「同步到一半崩溃 / tooldb 被清空 / 长时间离线」等极端场景。
 *
 * **不**在启动期自动调用（启动期只走 `bootMcpTools` 的缺失补齐）；
 * 应该由 UI 按钮 / 诊断命令 / 客户端显式修复动作触发。
 */
export async function syncAllMcpTools(
    mcp: McpRouteService,
    tooldb: ToolDBService,
    servers: readonly McpServerConfig[],
): Promise<SyncMcpToolsResult> {
    const enabledIds = servers
        .filter((s) => s.enabled !== false)
        .map((s) => s.id);
    const enabledSet = new Set(enabledIds);

    const persisted = await tooldb.listMcpServerStates();
    const removed = [...persisted.keys()].filter(
        (id) => !enabledSet.has(id),
    );
    if (removed.length > 0) {
        await removeMcpToolsFromToolDB(tooldb, removed);
    }

    return syncMcpToolsToToolDB(mcp, tooldb, enabledIds);
}

/**
 * `syncAllMcpTools` 的便捷版本：从 `configService` 读 servers，
 * 从 `appLife.globalToolDB` 读 tooldb。
 *
 * 供 `McpRoute.syncAllTools()` 直接使用——`route.ts` 属于 mcp 层，
 * 不直接 import `store` / `tooldb`；这里通过动态 import `store`
 * 弥补这一层的"注入"缺口。
 */
export async function syncAllMcpToolsFromConfig(
    mcp: McpRouteService,
): Promise<SyncMcpToolsResult> {
    const { configService } = await import("$libs/store/index.js");
    const raw = configService().get("mcpServers") as
        | McpServerConfig[]
        | undefined;
    const servers = raw ?? [];
    return syncAllMcpTools(mcp, appLife.globalToolDB, servers);
}

// ─────────────────────────────────────────────────────────────
// 配置变更编排
// ─────────────────────────────────────────────────────────────

/**
 * 配置变更编排。
 *
 * 直接消费 `mcpRoute.setServers` 的 diff：
 * - removed：从 tooldb 移除；
 * - changed：discover + 更新 tooldb；
 * - unchanged：不动。
 *
 * 与 `bootMcpTools` 的差异：本函数消费的是**用户刚触发的配置变更**
 * （UI 保存 / 单条 upsert），此时对该 server 做 discover 是合理的：
 * 用户明确期望"改完就生效"。
 */
export async function applyMcpChanges(
    mcp: McpRouteService,
    tooldb: ToolDBService,
    changes: SetServersResult,
): Promise<SyncMcpToolsResult> {
    await removeMcpToolsFromToolDB(tooldb, changes.removed);
    return syncMcpToolsToToolDB(mcp, tooldb, changes.changed);
}
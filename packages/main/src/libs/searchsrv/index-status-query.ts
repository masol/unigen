// packages/main/src/libs/searchsrv/index-status-query.ts
//
// 索引状态查询（读取侧）。
//
// 分工：
//   - index-status.ts        → 写入侧：各表 / 注册表在重建期间登记活动；
//   - index-status-query.ts  → 读取侧：业务 / RPC / UI 查询当前状态。
//
// 重要限制：
//   `IndexActivity` 结构本身 **不含 id 字段**（id 是
//   `IndexStatusService.#activities` 这个 Map 的 key，不会出现在快照里）。
//   因此单从 `getStatus().activities` 无法区分"某条活动是不是
//   embedding 重建"。
//
// 因此本模块针对"是否正在重建 embedding 索引"的问题，直接委托到
// `GlobalEmbeddingService.switching`（来源是 `GlobalSearchDB.rebuilding`），
// 这是同步快照，语义精确，不依赖广播是否已送达。
//
// 其它函数（`isIndexBusy` / `getIndexActivities`）不依赖 id，仍可用。

import type { IndexActivity } from "$types/shared/api/searchsrv.js";
import { getGlobalEmbeddingService } from "./global-embedding-service.js";
import {
    getIndexStatusService,
    type IndexStatusService,
} from "./index-status.js";

/**
 * 是否正在重建 Embedding 索引。
 *
 * 语义：`GlobalSearchDB.rebuilding === true` 的时间窗，覆盖
 * `onEmbeddingChanged → reindexAll` 全过程。期间所有表的向量会整体重算，
 * 语义检索结果可能不完整。
 *
 * 数据源选 `GlobalEmbeddingService.switching`，而不是 `IndexStatusService`：
 *   - 前者是同步快照，零成本；
 *   - 后者 `IndexActivity` 没有 id 字段，无法仅从快照区分重建类型。
 *
 * 使用方拿到 `true` 时的合理反应：
 *   - UI 展示"正在重建向量索引"；
 *   - 若在等待"检索可用"，轮询本函数至 false，或订阅 `evtbus` 的
 *     `"embedding:ready"` 事件（每次 state 就绪都会发）。
 */
export function isBuildingEmbeddingIndex(): boolean {
    return getGlobalEmbeddingService().switching;
}

/**
 * 是否**任何索引任务在进行中**（向量重建 + 表写入 + FTS optimize + Skill / KB 同步）。
 *
 * 语义比 `isBuildingEmbeddingIndex` 宽：包含给定快照中所有活动。
 * 适合"整库是否空闲"的粗粒度判断（例如：决定是否触发一次全量重扫，
 * 避免与进行中的任务打架）。
 *
 * 注意：本函数只报告"有活动"，**无法**告诉你这些活动是不是 embedding 重建——
 * 若只需判断 embedding 重建，请用 `isBuildingEmbeddingIndex()`。
 */
export function isIndexBusy(): boolean {
    return getIndexStatusService().getStatus().activities.length > 0;
}

/**
 * 返回当前**所有**索引活动快照，供 UI 直接渲染进度条。
 *
 * 返回浅拷贝（`IndexStatusService.getStatus` 已保证），修改不会影响内部状态。
 *
 * 每条 `IndexActivity` **不含 id**；若需要区分类型，请使用
 * `isBuildingEmbeddingIndex()` 或其它语义化方法。
 */
export function getIndexActivities(): IndexActivity[] {
    return getIndexStatusService().getStatus().activities;
}

/**
 * 便捷：返回 `IndexStatusService` 单例，等价于 `getIndexStatusService()`。
 *
 * 供调用方在需要订阅广播 / 直接调 `setStatus` 时使用；
 * 若仅做只读查询，请使用上面三个函数，语义更明确。
 */
export function getIndexStatusQueryService(): IndexStatusService {
    return getIndexStatusService();
}
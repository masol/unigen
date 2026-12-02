// packages/main/src/libs/tooldb/tool-row-diff.ts
//
// 工具行 diff 的共享辅助：判断持久化 row 与目标行内容是否一致，
// 以及按 id 生成 upsert / delete / skip 三分类。
//
// 动机：
//   `upsertTools` 会重新计算向量（embedding），即使 name / description
//   完全一致。每次启动、每次 `register()` 都触发 upsert 时，这会造成
//   无谓的 embedding 调用与外部服务配额消耗。
//
//   这里通过"内容未变则跳过"把同步收敛为真正的增量：
//     - 新增 / 内容变化  → upsert
//     - 现存但目标中缺失 → delete
//     - 现存且内容一致   → skip（不写库）

import type { ToolRow } from "$libs/searchsrv/index.js";

/**
 * 判断现有 row 与目标行内容是否一致（调用方按 id 对齐后使用）。
 *
 * 判据（重要）：**只看 name 和 description**。
 *
 * 为什么只比这两个字段：
 *   - 检索向量由 name + description 推导。二者一致即意味着向量一致，
 *     重建索引的结果不变。此时再调 `upsertTools` 只会无谓地重算
 *     embedding，浪费 CPU 与外部配额，是本次修复的核心动因；
 *   - 刻意不比较 metadata：
 *       * 存储层常常在写入时附加时间戳、`_vector_meta` 等内部字段，
 *         读回后与写入对象不严格相等；若参与比较，几乎每次启动都会
 *         误判为"内容变了"，diff 逻辑整体失效（此前的实现踩了这个坑，
 *         日志中每次启动都出现 `[Search] 追加写入 ... requestedEmbedding=true`）；
 *       * builtin 的 metadata（llmName / source / serverId）在 id 不变的
 *         前提下保持稳定；其中 llmName 在 getToolMeta 时从内存读取，
 *         数据库里的存值仅供调试，不参与实际调用决策；
 *       * MCP 场景的 metadata 变化（如 configFingerprint）通过专用路径
 *         `replaceMcpServerTools` 处理，不经过本函数。
 *
 * 代价：metadata 差异（例如因冲突导致 llmName 变更）不会立即刷新到 DB。
 * 可接受——
 *   - llmName 从内存获取，DB 值不参与功能；
 *   - 下次 name/description 变化时会顺带刷新 metadata；
 *   - 对 builtin 而言，tool name 固定不变，llmName 重命名只发生在同日
 *     不同 serverId 的极少数场景（builtin 没有 serverId，几乎不触发）。
 */
export function isToolRowUnchanged(
    existing: ToolRow | null | undefined,
    target: {
        name: string;
        description: string;
        /**
         * 保留字段仅为调用方便；**不参与比较**。
         * 有意不比较 metadata，理由见函数文档。
         */
        metadata?: unknown;
    },
): boolean {
    if (!existing) return false;
    return (
        String(existing.name) === target.name &&
        String(existing.description ?? "") === target.description
    );
}

/**
 * 对目标行与现存行做 diff，返回三类：需 upsert、需 delete、以及跳过数量。
 *
 * 只处理"id 前缀命中的行"由调用方自行过滤（不同调用方关注不同 source 前缀）。
 */
export function diffToolRows<
    T extends {
        id: string;
        name: string;
        description: string;
        metadata: unknown;
    },
>(
    existingRows: Iterable<ToolRow>,
    targetRows: T[],
): { upserts: T[]; toDelete: string[]; skipped: number } {
    const existingById = new Map<string, ToolRow>();
    for (const row of existingRows) {
        existingById.set(String(row.id), row);
    }

    const targetIds = new Set(targetRows.map((r) => r.id));
    const upserts: T[] = [];
    let skipped = 0;

    for (const row of targetRows) {
        if (isToolRowUnchanged(existingById.get(row.id), row)) {
            skipped += 1;
            continue;
        }
        upserts.push(row);
    }

    const toDelete = [...existingById.keys()].filter((id) => !targetIds.has(id));
    return { upserts, toDelete, skipped };
}
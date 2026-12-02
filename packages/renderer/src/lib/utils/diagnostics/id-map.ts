/**
 * 诊断 id → 展示名称映射。
 *
 * 背景：
 * - 主进程 / 业务模块上报任务警告时使用「稳定 id」作为去重键，例如
 *   `search.embedding.degraded` / `search.rerank.degraded`。
 * - 这个 id 会作为诊断面板的分组键，也需要在条目详情中展示。
 *   绝大多数 id 对人并不友好，需要替换为可读标题。
 *
 * 使用建议（示例，按需启用）：
 *   const TABLE: Record<string, string> = {
 *     "search.embedding.degraded": "向量检索引擎降级",
 *     "search.rerank.degraded": "重排序服务降级",
 *   };
 *   return TABLE[id] ?? id;
 *
 * 当前留空：原样返回 id。
 */
export function mapDiagnosticId(id: string): string {
    return id;
}
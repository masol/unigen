/**
 * 诊断处置动作查询。
 *
 * 背景：
 * - 部分诊断存在可执行的修复动作（打开设置、重试下载、查看日志等），
 *   诊断面板会为该条目渲染一个 action 按钮。
 * - 查询函数入参同时包含稳定 id 与最近一次消息文本，便于在 id 粒度不足时
 *   按消息内容做二次匹配。
 *
 * 使用示例（按需启用）：
 *   const TABLE: Record<string, () => void | Promise<void>> = {
 *     "search.embedding.degraded": () => openSettings("search.embedding"),
 *   };
 *   const run = TABLE[id];
 *   return run ? { label: "去处理", run } : null;
 *
 * 当前留空：一律返回 null（不展示 action 按钮）。
 */
export interface DiagnosticAction {
    label: string;
    run: () => void | Promise<void>;
}

export function queryDiagnosticAction(
    _id: string,
    _message: string,
): DiagnosticAction | null {
    return null;
}
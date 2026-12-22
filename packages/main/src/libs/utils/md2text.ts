// packages/main/src/lib/utils/md2text.ts
//
// Markdown → 纯文本转换。
//
// 使用场景：通过 IM 通道（如微信）把 AI 回复回声给用户时，聊天平台不支持
// Markdown 渲染，需要先把内容转换为纯文本再发送（否则用户会看到 `**bold**`、
// `` `code` `` 这些原始语法符号）。
//
// 当前实现：**原文透传（占位）**。
// 后续若引入实际转换逻辑（去除 Markdown 标记、列表符号统一、链接转文字等），
// 在此处替换实现即可 —— 调用方契约保持不变：输入字符串 → 输出纯文本字符串。
//
// 保持纯函数、无外部依赖，便于单测与本文件直接复用。

/**
 * 将 Markdown 文本转换为纯文本。
 *
 * 当前为占位实现：原样返回入参。
 */
export function md2text(content: string): string {
    return content;
}
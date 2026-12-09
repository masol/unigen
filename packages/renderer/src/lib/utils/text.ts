/**
 * 返回文本中第一个非空的 trim 后行；全部为空时返回空串。
 *
 * - 兼容 `\n` / `\r\n` / `\r` 三种换行；
 * - 纯空白的行视为空行跳过；
 * - 结尾无换行时正常返回最后一行。
 *
 * 典型用法：从多行 `desc` 中提取首个“有意义”的首行，作为卡片简介。
 */
export function getFirstNonEmptyLine(
    text: string | null | undefined,
): string {
    if (!text) return "";

    let start = 0;

    while (start < text.length) {
        const lf = text.indexOf("\n", start);
        const cr = text.indexOf("\r", start);

        const end = Math.min(
            lf === -1 ? text.length : lf,
            cr === -1 ? text.length : cr,
        );

        const line = text.slice(start, end).trim();
        if (line) return line;

        start = end + 1;

        // 兼容 CRLF：跳过 \r\n 中的 \n
        if (text[end] === "\r" && text[start] === "\n") {
            start += 1;
        }
    }

    return "";
}
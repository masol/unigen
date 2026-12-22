
function slash(path: string) {
    return path.replace(/\\/g, '/');
}

export function path2URL(path: string) {
    // 1. 转为正斜杠
    const normalized = slash(path);
    // 2. 确保以 "/" 开头（例如 windows 盘符 "C:/" 需要变成 "/C:/"）
    const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
    // 3. 编码特殊字符，但保留 / : @ 等字符
    const encoded = encodeURI(withLeadingSlash); // encodeURI 不会编码 / : @
    // 4. 拼接协议
    const url = `appfile://localhost${encoded}`;
    return url;
}


export function truncate(str: string, maxLength = 30, ellipsis = '...') {
    if (str.length <= maxLength) {
        return str;
    }
    return str.slice(0, maxLength) + ellipsis;
}



/**
 * 判定用户输入是否为"命令"。
 *
 * 规则：
 *   - 跳过前导空白，取首个非空白字符；
 *   - 必须是 "/"；
 *   - 紧随的字符若是 "/"、"*" 或空格，则视为源码注释 / 普通以斜杠开头的
 *     文本 —— 一律不算命令。
 *
 * 该判定只看首几字节，不扫描全字符串，避免长输入下的无谓开销。
 */
export function detectCommand(input: string): { isCommand: boolean; body: string } {
    const firstNonWhitespaceIndex = input.search(/\S/);
    if (firstNonWhitespaceIndex < 0) {
        return { isCommand: false, body: "" };
    }

    const commandMarker = input[firstNonWhitespaceIndex];
    const nextChar = input[firstNonWhitespaceIndex + 1];

    if (
        commandMarker !== "/" ||
        nextChar === "/" ||
        nextChar === "*" ||
        nextChar === " "
    ) {
        return { isCommand: false, body: input.trim() };
    }

    return { isCommand: true, body: input };
}
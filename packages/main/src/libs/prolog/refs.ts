// packages/main/src/libs/prolog/refs.ts
import nodePath from 'node:path';

/**
 * .pl 源文本的静态装载引用扫描、中性化与谓词头提取（纯函数，无 fs / 引擎依赖）。
 *
 * 设计定位（静态引用自动预装方案）：
 *  - master 对主文件文本做正则扫描，找出「静态写死的装载指令」，推导出应
 *    进入沙箱虚拟 FS 的文件清单，随装载 spec 下发 worker；调用方无需再传
 *    include 参数。
 *  - 预装完成后，应从源文本中**移除这些指令**（由 stripStaticLoadDirectives
 *    完成），否则 SWI 在加载主文件时会再次 consult 同一文件：
 *      · 匿名 source_file 追踪下，reconsult 会把目标文件的已装载子句清空重装
 *        → 同名 basename 文件相互覆盖（P0-3）；
 *      · 循环引用（a→b→a）会无界递归装载 → 子句爆炸（P0-4）。
 *    剥离后，被引文件由 worker 侧按依赖拓扑序单独 load_files，语义等价且
 *    稳定。
 *  - 只识别静态形态：consult / reconsult / ensure_loaded / use_module 的
 *    atom/字符串（带引号或裸）与列表参数，以及 `:- [文件].` / 行首独立
 *    `[文件].` 列表指令。
 *  - library(...)（SWI 内置库）忽略；含变量的计算型装载（consult(X)、
 *    映射构造的列表等）跳过——引擎运行到该指令时会以 existence_error
 *    显式报错，错误可见，与工具层纪律一致；此类知识应直接写进文件。
 *  - 扫描前剥离 Prolog 注释（% 行注释与 block 注释）；扫描时另跳过带引号的
 *    atom / 字符串（含转义与引号加倍转义），避免注释与字面量内的示例代码
 *    误触发装载（见 collectQuotedSpans / isInsideQuoted）。
 *  - **指令位置约束**：装载指令只有在 directive 位置（顶层 `:- ... .`）才具
 *    "加载文件"语义。子句体里的 `consult(X)` 是运行时谓词调用，既不能被当作
 *    静态引用预装，更不能被中和成 `true`（那会静默改写子句体）。
 *  - **位置约束补齐（本轮）**：行首独立的列表写法 `[a, b].` 同样要约束。
 *    子句体换行后的 `foo :-\n    [a, b].` 会被列表正则匹配到（`[` 在行首），
 *    而 `[1, 2]` 里的 `1` 经 refFromItem 还能过（裸 atom 字符集含数字）→ 平白
 *    多出 `1.pl` / `2.pl` 两个"引用"，最终报"引用目标缺失"。现在无 `:-` 前缀
 *    的列表写法要求 `[` 必须落在**顶层 term 起点**（见 isTopLevelTermStart）。
 *  - 保守优先：识别不了的形态一律跳过（宁漏勿误），由引擎在装载 / 执行期
 *    给出权威错误。
 */

/** 识别为「装载另一份知识文件」的谓词名。 */
const LOAD_PREDICATE_RE =
    /\b(?:consult|reconsult|ensure_loaded|use_module)\s*\(/g;

/**
 * 经典 consult 列表指令：`:- [a, b].` 或行首独立 `[a, b].`。
 * 要求 `]` 后（仅空白）紧跟句点，避免把子句体中的一般列表误判为指令。
 */
const LIST_DIRECTIVE_RE = /(^|\n)[ \t]*(:-[ \t]*)?\[([\s\S]*?)\][ \t]*\./g;

/** 引用省略扩展名时补的扩展名（SWI consult 对裸 atom 按 .pl 解析）。 */
export const REF_DEFAULT_EXT = '.pl';

/** 递归引用扫描的深度上限（对病态引用链的理智上限）。 */
export const MAX_REF_DEPTH = 32;

/**
 * 列表式指令（带 `:-` 前缀）被中和时用的文本：`true.`。
 *
 * 替换区间（见 collectStaticLoadMatches）的语义是「`:-` 之后、句点 `.`
 * 之后」——`:-` 与它前面的空白留在区间之外，会被原样保留。原文
 * `:- [lib/mid].` 于是变成 `:- true.`。
 *
 * ⚠️ 曾用 `':- true.'`：原文 `:- [a, b].` 于是变成 `:- :- true.`，SWI 在
 * 读取期报 `syntax_error(operator_clash)`，导致**任何**含静态装载指令的
 * 主文件都无法加载。
 *
 * 改动本常量前请务必确认替换区间是否仍「不含 `:-`」——**不含 `:-` 的区间
 * 请用 NEUTRALIZED_BARE_LIST_TEXT**。
 */
const NEUTRALIZED_DIRECTIVE_TEXT = 'true.';

/**
 * 行首独立 `[a, b].`（不带 `:-`）被中和时要用的文本：`:- true.`（**带** `:-`）。
 *
 * 为什么不能也用 `true.`：对该形态，替换区间就是整个 `[a, b].`（含句点），
 * 区间外**没有** `:-`。替换成 `true.` 会得到一个**顶层事实** `true.`——等于
 * 给内建谓词 `true/0` 定义子句，SWI 会报 permission_error 并丢掉该子句：
 * 文件看似加载成功，被引用的知识其实没进来（静默失效，极难排查）。
 * 替换成 `:- true.` 则落回一个合法空指令，与 `:- [...]` 形态归一。
 */
const NEUTRALIZED_BARE_LIST_TEXT = ':- true.';

/**
 * 谓词式指令（consult/ensure_loaded/... 调用）被中和时用的文本：`true`（**不带**句点）。
 *
 * 替换区间是「谓词名起点、`)` 之后一位」——只覆盖调用本身，不吞掉其后的
 * `.` / `,` / `)`。因此：
 *  - `:- consult(lib).` → `:- true.`（句点留在区间外，原样保留）；
 *  - `:- consult(lib), foo.` → `:- true, foo.`（逗号留在区间外）；
 *  - `:- (consult(lib)).` → `:- (true).`（外层括号留在区间外）。
 *
 * ⚠️ 曾把区间延到句点之后、文本用 `true.`，导致多目标 directive 里的
 * `consult(lib), foo.` 因 `consult(...)` 后不是 `.` 而被跳过——不中性化，
 * SWI 加载时会执行它（相对 CWD 解析找不到 → 错误被 load_files 吞掉；或
 * 恰好命中磁盘文件 → 重复加载）。改为只替换调用本身后，单目标结果与旧实现
 * 完全一致（`:- true.`），多目标也被正确中和。
 */
const NEUTRALIZED_CALL_TEXT = 'true';

// ----------------------------------------------------------------------------
// 注释剥离
// ----------------------------------------------------------------------------

/**
 * 剥离 Prolog 注释，保留带引号的 atom/字符串原文。
 *
 * 块注释以单个空格回填，避免剥离后把两侧 token 粘连成新词
 * （如 `a(block)consult` → `aconsult` 造成漏检/误检）。
 */
export function stripPrologComments(source: string): string {
    const out: string[] = [];
    let i = 0;
    const n = source.length;

    while (i < n) {
        const c = source[i];

        if (c === '%') {
            while (i < n && source[i] !== '\n') i++;
            continue;
        }

        if (c === '/' && source[i + 1] === '*') {
            const end = source.indexOf('*/', i + 2);
            i = end === -1 ? n : end + 2;
            out.push(' ');
            continue;
        }

        if (c === "'" || c === '"') {
            const end = skipQuoted(source, i);
            out.push(source.slice(i, end));
            i = end;
            continue;
        }

        out.push(c);
        i++;
    }

    return out.join('');
}

/**
 * 跳过一个带引号的字面量（atom '…' 或字符串 "…"），返回结束引号之后的下标。
 * 处理 `\\` 转义与引号加倍（'' / ""）转义；未闭合时返回文本末尾。
 */
function skipQuoted(text: string, start: number): number {
    const quote = text[start];
    let i = start + 1;
    while (i < text.length) {
        const c = text[i];
        if (c === '\\') {
            i += 2;
            continue;
        }
        if (c === quote) {
            if (text[i + 1] === quote) {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i++;
    }
    return text.length;
}

// ----------------------------------------------------------------------------
// 引号字面量区间（正则匹配的字面量免疫力）
// ----------------------------------------------------------------------------

/** 一条带引号字面量（'…' 或 "…"）在文本中的区间，左闭右开。 */
interface QuotedSpan {
    readonly start: number;
    readonly end: number;
}

/** 一段文本区间（左闭右开），用于标示 directive 的范围。 */
interface TextRange {
    readonly start: number;
    readonly end: number;
}

/**
 * 收集文本中所有带引号字面量的区间（与 skipQuoted 同一套扫描规则）。
 * 区间按 start 升序、互不重叠。文本保证已剥离注释（stripPrologComments）。
 */
function collectQuotedSpans(text: string): QuotedSpan[] {
    const spans: QuotedSpan[] = [];
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === "'" || c === '"') {
            const end = skipQuoted(text, i);
            spans.push({ start: i, end });
            i = end;
            continue;
        }
        i++;
    }
    return spans;
}

/**
 * 判断下标 idx 是否落在某个引号字面量内。
 *
 * 为什么需要：两个正则是在「含字面量原文」的文本上直接跑的，字面量里的
 * 示例代码（`doc(":- [a.pl].")`、`note('consult(x)')`）会被当成真指令——
 * 预装扫描会凭空多出引用（可能触发 P0-2 缺失报错），中性化则会篡改字面量
 * 自身的文本。过滤后与「只识别静态形态」的设计口径一致。
 */
function isInsideQuoted(spans: readonly QuotedSpan[], idx: number): boolean {
    // spans 按 start 升序且互不重叠 → 二分查找。
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const span = spans[mid];
        if (idx < span.start) hi = mid - 1;
        else if (idx >= span.end) lo = mid + 1;
        else return true;
    }
    return false;
}

// ----------------------------------------------------------------------------
// 顶层结构扫描：directive 区间 + term 起点
// ----------------------------------------------------------------------------

/** 顶层扫描结果：directive（`:- ... .`）区间与顶层 term 起点下标。 */
interface TopLevelScan {
    /** 所有 directive 区间（按 start 升序）。 */
    readonly directives: TextRange[];
    /** 所有顶层 term 的起始字符下标（跳过空白后；升序）。 */
    readonly termStarts: number[];
}

/**
 * 一次遍历同时产出 directive 区间与「顶层 term 起点」。
 *
 * directive 为什么重要：装载指令（consult/ensure_loaded/use_module）只有在
 * directive 位置才具有"加载文件"的意义——子句体里的 `consult(X)` 是运行时
 * 谓词调用，不能当成静态引用预装，更不能被中和成 true（否则会破坏子句体）。
 *
 * term 起点为什么重要：行首独立的 `[a, b].` 只在**它自己就是一个顶层 term**
 * 时才是 consult 指令；换行缩进写在子句体里的 `[a, b]` 不是（见
 * extractStaticLoadRefs 的列表分支）。
 *
 * 边界判定保守且简单：
 *  - 只认「句点之后 / 文件开头」出现的顶层 `:-`（`Head :- Body.` 里的 `:-`
 *    位于 `Head` 之后，不会被误判）；
 *  - 区间从 `:-` 起，到该 term 的顶层句点（含）止；
 *  - 引号字面量与 () / [] / {} 内的内容不参与边界判定。
 */
function scanTopLevel(source: string): TopLevelScan {
    const directives: TextRange[] = [];
    const termStarts: number[] = [];
    const n = source.length;
    let i = 0;
    let atTermStart = true;

    while (i < n) {
        const c = source[i];

        if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\uFEFF') {
            i++;
            continue;
        }
        if (atTermStart) termStarts.push(i);
        if (c === "'" || c === '"') {
            i = skipQuoted(source, i);
            atTermStart = false;
            continue;
        }
        if (atTermStart && c === ':' && source[i + 1] === '-') {
            const end = findTermEnd(source, i + 2);
            directives.push({ start: i, end });
            i = end;
            atTermStart = true;
            continue;
        }
        if (c === '(' || c === '[' || c === '{') {
            const close = findBalancedClose(source, i);
            i = close === -1 ? n : close + 1;
            atTermStart = false;
            continue;
        }
        if (c === '.') {
            // 数字小数点（`.2`）不是 term 结束。
            if (!/[0-9]/.test(source[i + 1] ?? '')) atTermStart = true;
            i++;
            continue;
        }
        atTermStart = false;
        i++;
    }
    return { directives, termStarts };
}

/**
 * 从 from 起找到当前 term 的顶层结束句点，返回句点之后一位的下标。
 * 跳过引号字面量与括号嵌套；未找到时返回文本末尾。
 */
function findTermEnd(source: string, from: number): number {
    let i = from;
    const n = source.length;
    let depth = 0;

    while (i < n) {
        const c = source[i];
        if (c === "'" || c === '"') {
            i = skipQuoted(source, i);
            continue;
        }
        if (c === '(' || c === '[' || c === '{') {
            depth++;
            i++;
            continue;
        }
        if (c === ')' || c === ']' || c === '}') {
            depth--;
            i++;
            continue;
        }
        if (c === '.' && depth === 0 && !/[0-9]/.test(source[i + 1] ?? '')) {
            return i + 1;
        }
        i++;
    }
    return n;
}

/** 从 openIdx（开括号下标）起找到匹配的闭括号下标；未找到返回 -1。 */
function findBalancedClose(source: string, openIdx: number): number {
    let depth = 0;
    let i = openIdx;
    const n = source.length;

    while (i < n) {
        const c = source[i];
        if (c === "'" || c === '"') {
            i = skipQuoted(source, i);
            continue;
        }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') {
            depth--;
            if (depth === 0) return i;
        }
        i++;
    }
    return -1;
}

/** 判断下标是否落在某个 directive 区间内（ranges 按 start 升序）。 */
function isInsideDirective(pos: number, ranges: readonly TextRange[]): boolean {
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = ranges[mid];
        if (pos < r.start) hi = mid - 1;
        else if (pos >= r.end) lo = mid + 1;
        else return true;
    }
    return false;
}

/** 判断下标是否恰好落在某个顶层 term 的起点上（starts 升序）。 */
function isTopLevelTermStart(starts: readonly number[], idx: number): boolean {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const cur = starts[mid];
        if (cur === idx) return true;
        if (cur < idx) lo = mid + 1;
        else hi = mid - 1;
    }
    return false;
}

// ----------------------------------------------------------------------------
// 静态装载引用提取
// ----------------------------------------------------------------------------

/**
 * 从 .pl 源文本提取静态装载引用（相对路径形式，posix 分隔符，已补 .pl）。
 * 顺序为出现序且去重；识别不了的形态静默跳过（宁漏勿误）。
 *
 * ⚠️ 只提取 directive 位置（顶层 `:- ... .`）的装载调用。子句体里的
 * `consult(...)` 是运行时谓词调用，不属于静态装载。
 */
export function extractStaticLoadRefs(rawSource: string): string[] {
    const source = stripPrologComments(rawSource);
    const spans = collectQuotedSpans(source);
    const scan = scanTopLevel(source);
    const refs: string[] = [];
    const seen = new Set<string>();

    const addRef = (ref: string | null): void => {
        if (ref !== null && !seen.has(ref)) {
            seen.add(ref);
            refs.push(ref);
        }
    };

    for (const m of source.matchAll(LOAD_PREDICATE_RE)) {
        // 谓词名落在字面量内 → 不是指令（字面量内的示例代码）。
        if (isInsideQuoted(spans, m.index!)) continue;
        // 不在 directive 位置 → 子句体/运行时调用，不参与静态预装。
        if (!isInsideDirective(m.index!, scan.directives)) continue;
        const openIdx = m.index! + m[0].length - 1;
        const inner = readBalancedParens(source, openIdx);
        if (inner === null) continue;

        const firstArg = firstTopLevelArg(inner);
        if (firstArg === null) continue;
        for (const item of parseArgItems(firstArg)) {
            addRef(refFromItem(item));
        }
    }

    for (const m of source.matchAll(LIST_DIRECTIVE_RE)) {
        // `[` 落在字面量内 → 不是指令（多行字符串里的示例代码）。
        const bracketIdx = m.index! + m[0].indexOf('[');
        if (isInsideQuoted(spans, bracketIdx)) continue;

        if (m[2]) {
            // `:- [...]`：带指令前缀，`[` 必然落在该 directive 区间内。
            if (!isInsideDirective(bracketIdx, scan.directives)) continue;
        } else {
            // 行首独立 `[...].`：只有「顶层 term 起点」才是一条 consult 指令。
            // 子句体换行后的列表（`foo :-\n    [a, b].`）是目标，不是装载指令
            // —— 否则 `[1, 2]` 会被读成 `1.pl` / `2.pl` 两个引用，直接以
            // "引用目标缺失"把整份知识打死。
            if (!isTopLevelTermStart(scan.termStarts, bracketIdx)) continue;
        }

        for (const item of splitTopLevel(m[3])) {
            addRef(refFromItem(item));
        }
    }

    return refs;
}

/**
 * 读取自 openIdx（'(' 的下标）开始的成对括号内容，返回两括号之间的原文。
 * 跳过引号字面量；括号不配平（到文本末尾）返回 null。
 */
function readBalancedParens(text: string, openIdx: number): string | null {
    let depth = 0;
    let i = openIdx;
    const start = openIdx + 1;

    while (i < text.length) {
        const c = text[i];
        if (c === "'" || c === '"') {
            i = skipQuoted(text, i);
            continue;
        }
        if (c === '(') depth++;
        else if (c === ')') {
            depth--;
            if (depth === 0) return text.slice(start, i);
        }
        i++;
    }
    return null;
}

/**
 * 取实参列表的第一个实参（顶层逗号切分，尊重括号/方括号/花括号嵌套与引号）。
 * use_module(File, Imports) 这类双参调用只取第一参。
 */
function firstTopLevelArg(inner: string): string | null {
    const first = splitTopLevel(inner)[0]?.trim();
    return first ? first : null;
}

/**
 * 顶层逗号切分（尊重 ()/[]/{} 嵌套深度与引号字面量）。
 *
 * `{}` 也参与深度计数：`foo({a, b}, c)` 的第 1 个实参是 `{a, b}`（不是
 * `{a` 和 `b}, c` 两半）。此前只数 ()/[]，花括号里的逗号会被当成实参分隔。
 */
function splitTopLevel(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    let i = 0;

    while (i < text.length) {
        const c = text[i];
        if (c === "'" || c === '"') {
            i = skipQuoted(text, i);
            continue;
        }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') depth--;
        else if (c === ',' && depth === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
        i++;
    }
    parts.push(text.slice(start));
    return parts;
}

/** 把调用实参归一为条目列表：列表实参拆项，标量实参单项。 */
function parseArgItems(arg: string): string[] {
    const t = arg.trim();
    if (t.startsWith('[') && t.endsWith(']')) {
        return splitTopLevel(t.slice(1, -1));
    }
    return [t];
}

/**
 * 单个条目 → 相对路径引用；不可静态解析返回 null。
 *  - library(...) 忽略（SWI 内置库，不是项目文件）；
 *  - 变量（大写/_ 开头）、含括号/花括号的计算项跳过；
 *  - 裸 atom 只接受保守路径字符集，避免吞下操作符或残缺 term；
 *  - 引号项剥引号并反转义；
 *  - 绝对路径（/、盘符、~）与含 '..' 段的引用拒绝——引用只允许向下；
 *  - 无扩展名补 .pl；非 .pl 扩展名跳过（引擎执行到时会显式报错）。
 */
function refFromItem(item: string): string | null {
    const t = item.trim();
    if (!t) return null;
    if (/^library\s*\(/i.test(t)) return null;
    if (/^[A-Z_]/.test(t)) return null;
    if (/[(){}]/.test(t)) return null;

    let ref: string;
    const quoted =
        (t.startsWith("'") && t.endsWith("'") && t.length >= 2) ||
        (t.startsWith('"') && t.endsWith('"') && t.length >= 2);
    if (quoted) {
        try {
            ref = unquotePrologLiteral(t);
        } catch {
            return null;
        }
    } else {
        ref = t;
        if (!/^[A-Za-z0-9_./\\-]+$/.test(ref)) return null;
    }

    ref = ref.replace(/\\/g, '/').replace(/\/+$/, '');
    if (
        !ref ||
        ref === '.' ||
        ref.startsWith('/') ||
        /^[a-zA-Z]:/.test(ref) ||
        ref.startsWith('~') ||
        ref.split('/').includes('..')
    ) {
        return null;
    }

    const ext = nodePath.posix.extname(ref);
    if (ext === '') ref += REF_DEFAULT_EXT;
    else if (ext.toLowerCase() !== REF_DEFAULT_EXT) return null;

    return ref;
}

/** 剥掉外层引号并反转义（\\ 转义与引号加倍），得到原始文本。 */
function unquotePrologLiteral(quoted: string): string {
    const quote = quoted[0];
    const body = quoted.slice(1, -1);
    let out = '';

    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c === '\\' && i + 1 < body.length) {
            i++;
            out += body[i];
            continue;
        }
        if (c === quote && body[i + 1] === quote) {
            out += quote;
            i++;
            continue;
        }
        if (c === quote) {
            throw new Error(`unterminated quoted literal: ${quoted}`);
        }
        out += c;
    }
    return out;
}

// ----------------------------------------------------------------------------
// 引用解析
// ----------------------------------------------------------------------------

/**
 * 把相对引用解析为绝对路径，并强制其位于 rootDir（主文件所在目录）之内
 * ——引用只允许主文件目录树内（同目录或子目录），越界返回 null。
 * baseDir 是「发起引用的文件所在目录」（递归扫描时随层变化）。
 */
export function resolveStaticRef(
    ref: string,
    baseDir: string,
    rootDir: string,
): string | null {
    const abs = nodePath.resolve(baseDir, ref);
    const rel = nodePath.relative(rootDir, abs);
    if (isEscapingRel(rel)) return null;
    return abs;
}

/**
 * rel 是 `relative(rootDir, abs)` 的结果：空串（abs 恰为 rootDir 本身）、
 * 越界（恰为 '..' 或以 '..<sep>' 开头）或跨盘符绝对路径，都算越界。
 *
 * ⚠️ 不要写成 `rel.startsWith('..')`：像 `..foo.pl` 这种**合法**文件名
 * （名字以两个点开头，但仍在 rootDir 内）会被误判成越界并被静默丢弃
 * （表现为「引用目标消失了」，很难排查）。
 */
function isEscapingRel(rel: string): boolean {
    return (
        rel === '' ||
        rel === '..' ||
        rel.startsWith(`..${nodePath.sep}`) ||
        nodePath.isAbsolute(rel)
    );
}

// ----------------------------------------------------------------------------
// 静态指令中性化（预装后从源文本移除，避免 SWI reconsult 语义造成
// 同名覆盖 / 循环装载）
// ----------------------------------------------------------------------------

/**
 * 在源文本中，把已被 includeFiles 覆盖的静态装载指令替换为无害指令。
 *
 * 为什么要做：预装把被引文件写入虚拟 FS 后，主文件/被引文件里的
 * `:- consult(...)` / `:- ensure_loaded(...)` 指令仍会在 SWI 加载期执行；
 * swipl-wasm 下 source_file/1 无追踪，reconsult 行为退化为「清空同源子句
 * 后重装」，导致：
 *   - 同名 basename 文件相互覆盖（后加载抹掉先加载，P0-3）；
 *   - 循环引用无界递归装载（P0-4）。
 *
 * 中性化条件（保守）：
 *   - 新增解析出的 relPath 必须 ∈ installedRefs 集合（master 已预装）；
 *   - 指令本身必须来自静态、可解析的参数（refFromItem 非 null）；
 *   - `:- [a, b].` 列表指令中若任一元素无法解析或不在 installedRefs 中，
 *     保持不动（整体语义难以拆分，交回 SWI 处理）。
 *
 * 剥离算法：按 stripPrologComments 后得到的【字符索引】在原始 source 上
 * 工作，避免错位；对每个静态装载调用/列表指令改写为「指令头 `:-` 保留
 * + 替换为 true.」（见 NEUTRALIZED_DIRECTIVE_TEXT 的说明）；行首独立
 * `[...].`（区间内不含 `:-`）则改写为 `:- true.`（见
 * NEUTRALIZED_BARE_LIST_TEXT）；谓词式调用只替换调用本身（见
 * NEUTRALIZED_CALL_TEXT 的说明）。
 *
 * 若 installedRefs 为空，直接返回源文本（无改写）。
 */
export function stripStaticLoadDirectives(
    rawSource: string,
    installedRefs: ReadonlySet<string>,
    baseDir: string,
    rootDir: string,
): string {
    if (installedRefs.size === 0) return rawSource;

    const matches = collectStaticLoadMatches(rawSource);
    if (matches.length === 0) return rawSource;

    // 解析每条 match 涉及的 ref；若所有 ref 都在 installedRefs 内，则记为
    // 待替换区间。baseDir 用于把相对引用归一为绝对路径再转"相对 rootDir
    // 的 posix 相对路径"，以与 installedRefs 的键（relPath/toPosixRelPath
    // 结果保持一致）。
    const resolvedInstalled = new Set<string>();
    for (const r of installedRefs) {
        const abs = resolveStaticRef(r, rootDir, rootDir);
        if (abs !== null) resolvedInstalled.add(nodePath.resolve(abs));
    }

    const replacements: Array<{ start: number; end: number; text: string }> = [];
    for (const m of matches) {
        const itemRefs = m.items;
        if (itemRefs.length === 0) continue;

        let allOk = true;
        for (const item of itemRefs) {
            const ref = refFromItem(item);
            if (ref === null) { allOk = false; break; }
            const abs = resolveStaticRef(ref, baseDir, rootDir);
            if (abs === null || !resolvedInstalled.has(nodePath.resolve(abs))) {
                allOk = false;
                break;
            }
        }
        if (allOk) replacements.push({ start: m.start, end: m.end, text: m.text });
    }

    if (replacements.length === 0) return rawSource;

    // 从后往前替换，避免偏移。
    replacements.sort((a, b) => b.start - a.start);
    let out = rawSource;
    for (const r of replacements) {
        out = out.slice(0, r.start) + r.text + out.slice(r.end);
    }
    return out;
}

/**
 * 收集静态装载指令的「文本匹配」（未过滤 installedRefs，仅做语法级识别）。
 *
 * 返回的 match.start 是「装载体起点」（谓词分支 = 谓词名处、列表分支 = `[`），
 * match.end 是「指令末尾之后一位」：
 *  - 谓词式：`(` 匹配的 `)` 之后一位（**不含**其后的 `.` / `,`）；
 *  - 列表式：句点 `.` 之后一位。
 *
 * ⚠️ start 不在 `:-` 上，`:-` 及其前导空白/换行留在区间之外。因此替换文本
 * 不能一律用 `true.`：`:- [...]` 形态可以用（区间外有 `:-`），**行首独立
 * `[...].` 形态不行**（区间外没有 `:-`，会变成顶层事实 `true.`）——所以
 * 每条 match 自带替换文本 `text`。
 *
 * ⚠️ 谓词式的 end 是「调用结束」而不是「句点之后」：多目标 directive
 * `:- consult(lib), foo.` 里 `consult(lib)` 后是 `,`，若要求句点会漏掉
 * 中性化（SWI 加载时照样执行它）。只替换调用本身（`consult(x)` → `true`），
 * 既覆盖单目标也覆盖多目标，且单目标结果与旧实现一致（`:- true.`）。
 *
 * 与 extractStaticLoadRefs 共用同一套语法识别（含字面量过滤、directive 位置
 * 过滤），避免两处实现漂移。
 */
interface StaticLoadMatch {
    start: number;
    end: number;
    items: string[];
    /** 用于替换 [start, end) 的文本（见 NEUTRALIZED_*_TEXT 的说明）。 */
    text: string;
}

function collectStaticLoadMatches(rawSource: string): StaticLoadMatch[] {
    const source = stripPrologComments(rawSource);
    const spans = collectQuotedSpans(source);
    const scan = scanTopLevel(source);

    const matches: StaticLoadMatch[] = [];

    // 1) 谓词式指令：consult / reconsult / ensure_loaded / use_module。
    const lowerSource = source; // 仅用于快速查找，原文用 rawSource
    const re = new RegExp(LOAD_PREDICATE_RE.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(lowerSource)) !== null) {
        // 字面量内的示例代码不参与中性化（否则会篡改字面量本身）。
        if (isInsideQuoted(spans, m.index)) continue;
        // 子句体里的 consult(...) 不是 directive → 不中性化。
        if (!isInsideDirective(m.index, scan.directives)) continue;
        const openIdx = m.index + m[0].length - 1; // '(' 在剥离后文本中的下标
        const closeIdx = findBalancedParenClose(lowerSource, openIdx);
        if (closeIdx === -1) continue;

        const inner = lowerSource.slice(openIdx + 1, closeIdx);
        const firstArg = firstTopLevelArg(inner);
        const items = firstArg === null ? [] : parseArgItems(firstArg);

        // 将剥离后位置的 start/end 映射回原文。
        // start 落在谓词名起点（`:-` 之外），end 是匹配的 `)` 之后一位。
        const origStart = mapToOriginalIndex(rawSource, m.index);
        const origEnd = mapToOriginalIndex(rawSource, closeIdx + 1);
        if (origStart === -1 || origEnd <= origStart) continue;

        matches.push({
            start: origStart,
            end: origEnd,
            items,
            text: NEUTRALIZED_CALL_TEXT,
        });
    }

    // 2) 列表指令 `:- [a, b].` / 行首独立 `[a, b].`
    const listRe = new RegExp(LIST_DIRECTIVE_RE.source, 'g');
    let lm: RegExpExecArray | null;
    while ((lm = listRe.exec(lowerSource)) !== null) {
        const items = splitTopLevel(lm[3]);
        const headPrefixLen = lm[0].indexOf('['); // '[' 在整体匹配中的偏移
        const startInMatched = lm.index + headPrefixLen;
        // `[` 落在字面量内 → 示例代码，跳过。
        if (isInsideQuoted(spans, startInMatched)) continue;

        const hasDirectivePrefix = Boolean(lm[2]);
        if (hasDirectivePrefix) {
            if (!isInsideDirective(startInMatched, scan.directives)) continue;
        } else if (!isTopLevelTermStart(scan.termStarts, startInMatched)) {
            // 子句体换行后的列表不是指令 → 绝不能中和（那会改写子句体）。
            continue;
        }

        const endInMatched = lm.index + lm[0].length;
        const origStart = mapToOriginalIndex(rawSource, startInMatched);
        const origEnd = mapToOriginalIndex(rawSource, endInMatched);
        if (origStart === -1 || origEnd <= origStart) continue;

        matches.push({
            start: origStart,
            end: origEnd,
            items,
            text: hasDirectivePrefix
                ? NEUTRALIZED_DIRECTIVE_TEXT
                : NEUTRALIZED_BARE_LIST_TEXT,
        });
    }

    // 排序去重（谓词式与列表式可能重叠：谓词 regex 不会匹配 `[`，暂不重叠；
    // 但保留此步保证后续区间替换不重叠）。
    matches.sort((a, b) => a.start - b.start);
    const merged: StaticLoadMatch[] = [];
    for (const cur of matches) {
        const last = merged[merged.length - 1];
        if (last && cur.start < last.end) {
            // 重叠：保留先出现者（保守）。
            continue;
        }
        merged.push(cur);
    }
    return merged;
}

/**
 * 在剥离后文本下标 space 处，返回原文对应下标。
 *
 * stripPrologComments 的转换：注释段删除（块注释回填单空格），字面量保留。
 * 因此原文 → 剥离后是"删除"非字面量的注释字符、块注释替换为 1 个空格。
 * 逆向时，按同一逻辑反向遍历原文，直到遇到「剥离后已消耗 = space」，
 * 返回当前原文下标。
 *
 * 注意：该映射是保守的——块注释回填的「空格」在原文里没有对应字符，
 * 这里用 `consumed += 1` 后继续从注释之后遍历，因此映射结果可能落在注释
 * 之后的原文位置。对本模块的用途（定位整条指令的区间）是安全的。
 */
function mapToOriginalIndex(rawSource: string, spaceIdx: number): number {
    if (spaceIdx <= 0) return 0;
    let consumed = 0;
    let i = 0;
    const n = rawSource.length;

    while (i < n) {
        if (consumed >= spaceIdx) return i;
        const c = rawSource[i];

        if (c === '%') {
            while (i < n && rawSource[i] !== '\n') i++;
            continue;
        }
        if (c === '/' && rawSource[i + 1] === '*') {
            const end = rawSource.indexOf('*/', i + 2);
            i = end === -1 ? n : end + 2;
            consumed += 1; // 单空格
            continue;
        }
        if (c === "'" || c === '"') {
            const end = skipQuoted(rawSource, i);
            consumed += end - i;
            i = end;
            continue;
        }
        consumed += 1;
        i += 1;
    }
    return i;
}

function findBalancedParenClose(text: string, openIdx: number): number {
    let depth = 0;
    let i = openIdx;
    while (i < text.length) {
        const c = text[i];
        if (c === "'" || c === '"') { i = skipQuoted(text, i); continue; }
        if (c === '%') { while (i < text.length && text[i] !== '\n') i++; continue; }
        if (c === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end === -1 ? text.length : end + 2;
            continue;
        }
        if (c === '(') depth++;
        else if (c === ')') {
            depth--;
            if (depth === 0) return i;
        }
        i++;
    }
    return -1;
}

// ----------------------------------------------------------------------------
// 不支持自动预装的装载指令检测（显式报错，避免静默忽略）
// ----------------------------------------------------------------------------

/**
 * 找出「无法自动预装」的装载指令，返回可读描述列表（空 = 全部支持）。
 *
 * 为什么必须显式报错：在 swipl-wasm 中，directive 执行期的
 * existence_error / instantiation_error 会被 load_files 吞掉
 * （`syntax_errors(error)` 只影响语法错误），结果就是「文件看起来加载成功，
 * 但被引用的知识根本没进来」。此类静默失败极难排查，与工具文档
 * 「会显式报错」的承诺不符——因此这里在 master 侧静态检出并上抛。
 *
 * 识别范围（仅 directive 体内）：
 *  - consult / reconsult / ensure_loaded / use_module：首参无法静态解析为
 *    项目内文件（变量、计算项、绝对路径、`..` 越界、非 .pl 扩展名）时报告；
 *    library(...) 与静态字面量放行；
 *  - include/1：文档明确不支持自动预装，一律报告；
 *  - 列表式指令 `:- [a, b].`：逐项做同样检查（此前漏检 → 越界/计算项的
 *    条目会被静默跳过，既不预装也不报错）。
 *
 * 注意：本函数只做语法级检出，不校验文件是否存在（缺失由
 * `missingRefs` 报错）也不校验同名冲突（由 `basenameCollisions` 报错）。
 */
export function findUnsupportedLoadDirectives(rawSource: string): string[] {
    const source = stripPrologComments(rawSource);
    const spans = collectQuotedSpans(source);
    const ranges = scanTopLevel(source).directives;
    const problems: string[] = [];
    const seen = new Set<string>();

    const add = (text: string): void => {
        if (!seen.has(text)) {
            seen.add(text);
            problems.push(text);
        }
    };

    const CALL_RE = /\b(consult|reconsult|ensure_loaded|use_module|include)\s*\(/g;

    for (const range of ranges) {
        const slice = source.slice(range.start, range.end);
        const re = new RegExp(CALL_RE.source, 'g');
        let m: RegExpExecArray | null;

        while ((m = re.exec(slice)) !== null) {
            const absIdx = range.start + m.index;
            if (isInsideQuoted(spans, absIdx)) continue;

            const pred = m[1];
            const openIdx = absIdx + m[0].length - 1;
            const inner = readBalancedParens(source, openIdx);
            const firstArg = inner === null ? null : firstTopLevelArg(inner);

            if (pred === 'include') {
                add(`${pred}(${firstArg ?? '?'}) 不支持自动预装，请直接内联或改用 consult`);
                continue;
            }
            if (inner === null || firstArg === null || !isStaticLoadTarget(firstArg)) {
                add(
                    `${pred}(${firstArg ?? '?'}) 无法静态解析为项目内文件` +
                    '（变量/计算项/绝对路径/.. 越界/非 .pl 扩展名），无法自动预装',
                );
            }
        }
    }

    // 列表式指令 `:- [a, b].`：逐项做同样的静态性检查。
    //
    // 为什么必须做：extractStaticLoadRefs 里 refFromItem 解析不了的条目
    // （变量、计算项、绝对路径、`..` 越界、非 .pl 扩展名）会被**静默跳过**
    // ——既不预装也不报错；而该指令本身也不会被 stripStaticLoadDirectives
    // 中和（它要求所有条目都在 installedRefs 内），于是 SWI 在装载期照样
    // 执行它，错误又被 load_files 吞掉 → 与「会显式报错」的承诺相反。
    // 实测：`:- ['../sub/b'].` 既不加载也不报错。谓词式指令在上面已有
    // 等价检查，列表式此前漏了。
    //
    // 只认显式指令形态（带 `:-` 前缀）且位于 directive 区间内：行首独立的
    // `[a, b].` 是普通列表项事实（顶层的 '.'/2 事实），不是装载指令，
    // 不能按指令语义去拒绝它。
    const listRe = new RegExp(LIST_DIRECTIVE_RE.source, 'g');
    let lm: RegExpExecArray | null;
    while ((lm = listRe.exec(source)) !== null) {
        if (!lm[2]) continue; // 无 `:-` 前缀 → 不是 directive
        const bracketIdx = lm.index + lm[0].indexOf('[');
        if (isInsideQuoted(spans, bracketIdx)) continue;
        if (!isInsideDirective(bracketIdx, ranges)) continue;
        for (const item of splitTopLevel(lm[3])) {
            const t = item.trim();
            if (t.length === 0) continue;
            if (refFromItem(t) === null) {
                add(
                    `[${t}] 无法静态解析为项目内文件` +
                    '（变量/计算项/绝对路径/.. 越界/非 .pl 扩展名），无法自动预装',
                );
            }
        }
    }

    return problems;
}

/**
 * 装载实参是否可静态解析：library(...) 或项目内静态字面量（含列表）。
 *
 * ⚠️ library(...) 内部也必须是静态名（atom 或 atom/atom 路径）。
 * 变量（library(X)）或计算项属于动态装载，SWI 在加载期抛
 * instantiation_error 会被 load_files 吞掉 → 静默失败；此前
 * `/^library\s*\(/` 只看前缀不看内部，会让这类动态调用漏检报错。
 */
function isStaticLoadTarget(arg: string): boolean {
    const t = arg.trim();
    if (/^library\s*\(/i.test(t)) {
        // 剥掉 library( 与尾部 )；内部保持为静态名字才视为支持。
        const inner = t
            .replace(/^library\s*\(/i, '')
            .replace(/\)\s*$/, '')
            .trim();
        // 静态 library 名：小写字母起头 + 字母数字下划线，可含 / 分隔。
        // 例：clpfd、swi/apply、http/http_server；变量（X、_X）或计算项
        // （含括号/操作符/花括号等）都会被拒 → 由调用方显式报
        // "无法静态解析"。
        return /^[a-z][A-Za-z0-9_]*(?:\/[a-z][A-Za-z0-9_]*)*$/.test(inner);
    }
    const items = parseArgItems(t);
    if (items.length === 0) return false;
    return items.every((item) => refFromItem(item) !== null);
}

// ----------------------------------------------------------------------------
// 跨文件谓词头提取（用于「跨文件重定义 = 静默丢子句」的冲突检测）
// ----------------------------------------------------------------------------

/**
 * 一个 .pl 源文件里的谓词头概览。
 *
 * - `heads`：文件里出现的**子句头**谓词标识（`name/arity`；DCG 为
 *   `name//arity`），去重、出现序。
 * - `multifile`：文件里显式声明 `:- multifile ...` 的谓词标识。
 *
 * 用途：实例层把各文件的 heads 聚合起来，同一标识出现在**多个文件**里就
 * 意味着 SWI 的跨文件重定义——后装载者整体覆盖先前的定义（不是子句合并），
 * 先装载文件的子句被静默丢弃。该情况必须显式报错，除非该标识被
 * `:- multifile` 声明（那是 SWI 唯一允许「多文件贡献子句」的正当写法）。
 *
 * 提取是**保守**的：只认「以裸 atom 或引号 atom 起头、且整段就是一个
 * 谓词头」的子句（`foo.` / `foo(X, Y).` / `foo(X) :- body.` /
 * `foo --> body.`）。凡识别不了的形态（操作符表达式 `a + b --> ...`、
 * 括号包裹的头、模块限定 `m:foo(X)`、变量/数字起头的项……）一律跳过
 * ——宁漏勿误：漏了只是少了这道检查（回到从前的静默覆盖），误了会把
 * 用户根本没错的文件判死。
 */
export interface ClauseIndicatorInfo {
    readonly heads: string[];
    readonly multifile: string[];
}

/**
 * 提取一个源文件的谓词头概览（纯函数，可脱离引擎与 fs 测试）。
 */
export function extractClauseIndicatorInfo(rawSource: string): ClauseIndicatorInfo {
    const source = stripPrologComments(rawSource);
    const heads = new Set<string>();
    const multifile = new Set<string>();

    for (const term of splitTopLevelTerms(source)) {
        const t = term.trim();
        if (t.length === 0) continue;

        if (/^(:-|\?-)/.test(t)) {
            // 指令：只关心 multifile 声明（那是「允许多文件定义」的唯一豁免）。
            for (const pi of directiveMultifileIndicators(t)) multifile.add(pi);
            continue;
        }

        const sep = findClauseSeparator(t);
        const headText = (sep === null ? t : t.slice(0, sep.index)).trim();
        const head = parsePlainHead(headText);
        if (head === null) continue;
        heads.add(
            sep !== null && sep.dcg
                ? `${head.name}//${head.arity}`
                : `${head.name}/${head.arity}`,
        );
    }

    return { heads: [...heads], multifile: [...multifile] };
}

/**
 * 切分顶层 term（不含结束句点）。
 *
 * 与 scanTopLevel 同一套边界规则：跳过引号字面量、跟踪 ()/[]/{} 深度、
 * 顶层 `.`（且后随数字时视为小数点）为 term 结束。末尾没有句点的残段也
 * 作为最后一个 term 返回（由调用方的保守解析处理）。
 */
function splitTopLevelTerms(source: string): string[] {
    const terms: string[] = [];
    const n = source.length;
    let start = -1;
    let i = 0;
    let depth = 0;

    while (i < n) {
        const c = source[i];

        if (c === "'" || c === '"') {
            if (start === -1) start = i;
            i = skipQuoted(source, i);
            continue;
        }
        if (c === '(' || c === '[' || c === '{') {
            if (start === -1) start = i;
            depth++;
            i++;
            continue;
        }
        if (c === ')' || c === ']' || c === '}') {
            if (start === -1) start = i;
            if (depth > 0) depth--;
            i++;
            continue;
        }
        if (depth === 0 && c === '.' && !/[0-9]/.test(source[i + 1] ?? '')) {
            if (start !== -1) terms.push(source.slice(start, i));
            start = -1;
            i++;
            continue;
        }
        if (start === -1 && !/\s/.test(c)) start = i;
        i++;
    }
    if (start !== -1) terms.push(source.slice(start));

    return terms;
}

/**
 * 在一个顶层 term 文本里找「头尾分隔符」：顶层 `:-`（规则）或 `-->`（DCG），
 * 取最先出现者；没有则 term 就是一条事实（返回 null）。
 */
function findClauseSeparator(
    termText: string,
): { readonly index: number; readonly dcg: boolean } | null {
    let depth = 0;
    let i = 0;

    while (i < termText.length) {
        const c = termText[i];
        if (c === "'" || c === '"') {
            i = skipQuoted(termText, i);
            continue;
        }
        if (c === '(' || c === '[' || c === '{') { depth++; i++; continue; }
        if (c === ')' || c === ']' || c === '}') {
            if (depth > 0) depth--;
            i++;
            continue;
        }
        if (depth === 0) {
            if (c === ':' && termText[i + 1] === '-') {
                return { index: i, dcg: false };
            }
            if (c === '-' && termText[i + 1] === '-' && termText[i + 2] === '>') {
                return { index: i, dcg: true };
            }
        }
        i++;
    }
    return null;
}

/**
 * 解析「普通谓词头」文本：`name` 或 `name(Arg1, ..., ArgN)`，整段必须被
 * 完整消费（头部后面不得再有别的东西）。识别不了的形态返回 null。
 */
function parsePlainHead(
    headText: string,
): { readonly name: string; readonly arity: number } | null {
    const t = headText.trim();
    if (t.length === 0) return null;

    let i;
    let name: string;
    const first = t[0];

    if (first === "'") {
        const end = skipQuoted(t, 0);
        if (end <= 1) return null;
        try {
            name = unquotePrologLiteral(t.slice(0, end));
        } catch {
            return null;
        }
        i = end;
    } else if (/[a-z]/.test(first)) {
        let j = 1;
        while (j < t.length && /[A-Za-z0-9_]/.test(t[j])) j++;
        name = t.slice(0, j);
        i = j;
    } else {
        // 变量 / 数字 / 列表 / 括号 / 字符串 / 操作符起头：不是可静态判定的
        // 普通谓词头，一律跳过（宁漏勿误）。
        return null;
    }

    while (i < t.length && /\s/.test(t[i])) i++;

    let arity = 0;
    if (i < t.length && t[i] === '(') {
        const close = findBalancedClose(t, i);
        if (close === -1) return null;
        const inner = t.slice(i + 1, close);
        arity = inner.trim().length === 0 ? 0 : splitTopLevel(inner).length;
        i = close + 1;
        while (i < t.length && /\s/.test(t[i])) i++;
        if (i !== t.length) return null; // `foo(X) bar` 之类 → 跳过
    } else if (i !== t.length) {
        return null; // `a + b`、`a = b` 这类操作符表达式 → 跳过
    }

    return { name, arity };
}

/**
 * 从 `:- multifile ...` / `?- multifile ...` 指令文本里抽出谓词标识。
 * 非 multifile 指令返回空数组。
 *
 * 兼容写法：`multifile foo/1, bar/2`、`multifile(foo/1).`、
 * `multifile 'my pred'/1.`，以及 DCG 形式 `multifile foo//2.`
 * （分隔符为 `//`，标识生成 `foo//2`，与 extractClauseIndicatorInfo
 * 里 DCG 头的标识格式一致——否则 DCG 谓词在多文件定义时会被误判冲突）。
 */
function directiveMultifileIndicators(termText: string): string[] {
    const body = termText.replace(/^(:-|\?-)\s*/, '');
    if (!/^multifile\b/.test(body)) return [];

    const out: string[] = [];
    // 分隔符 `//` 必须排在 `/` 前：正则从左到右尝试，`foo//2` 时先试
    // `\/\/` 成功；`foo/1` 时 `\/\/` 失败再回落 `\/`。
    const re = /(?:'((?:[^'\\]|\\.|'')*)'|([a-z][A-Za-z0-9_]*))\s*(\/\/|\/)\s*(\d+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
        const raw = m[1] !== undefined ? m[1] : m[2];
        const name = raw.replace(/''/g, "'").replace(/\\(.)/g, '$1');
        out.push(`${name}${m[3]}${m[4]}`);
    }
    return out;
}
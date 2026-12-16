import {
    getLanceRuntime,
    type LanceRuntime,
} from "$libs/searchsrv/lance-runtime.js";
import { resolveFtsTokenizer } from "$libs/searchsrv/schema.js";
import Logger from "electron-log/main.js";
import { extractKeywords } from "yake-ts";
import { STOPWORDS as EN_STOPWORDS } from "yake-ts/stopwords/en";
import { STOPWORDS as ZH_STOPWORDS } from "yake-ts/stopwords/zh";

const DEFAULT_TITLE_KEYWORD_LIMIT = 20;
const DEFAULT_MAX_NGRAM_SIZE = 3;
const DEFAULT_TITLE_TARGET_LENGTH = 100;

/**
 * 合并中英文两套 stopwords 作为 YAKE 的停止词表。
 *
 * 为什么不引入语言探测库（franc / cld3 / tinyld 等）而是直接合并：
 * - 我们真正需要区分的只是“中文 vs 英文”这一个二值问题，字符判据或合并都够用，
 *   语言探测会引入不必要依赖；
 * - 中英混排是常态（中文描述里夹英文标识符 / 代码块），单套 stopword 只对
 *   一种语言生效，另一边的虚词仍会污染候选池；合并后两边都能过滤；
 * - 合并成 Set 后查询是 O(1)，误伤概率低：英文里真正会命中中文变量名的只有
 *   `a` / `i` / `in` 这类极短词，它们本身信息量也低。
 *
 * 特别提醒：YAKE 里 stopwords 不只影响最终的 top-K —— 它也参与
 *   1) 候选短语的边界修剪（`文件 的 内容` 被剪成 `文件 内容`）；
 *   2) relatedness 打分（虚词密集的候选被压低）。
 * 缺了中文 stopwords 时，`的` / `了` / `是` 不只是作为垃圾关键词出现，
 * 还会污染整个候选池和排序。
 *
 * 注：`yake-ts` 的默认 stopwords 是 bundled English，所以合并时必须保留
 * EN_STOPWORDS，否则英文侧会退化。
 */
const STOPWORDS = new Set<string>([...EN_STOPWORDS, ...ZH_STOPWORDS]);

export interface GetTitleOptions {
    /**
     * 最多保留的关键词数量，默认 20。
     *
     * 注意：YAKE 的 `limit` 是关键词数量，不是字符数，无法直接控制最终长度；
     * 想让 `maxLength` 有足够的候选到达目标，建议保持较大的值（>= 15）。
     */
    limit?: number;
    /** YAKE 候选短语最大词数，默认 3。 */
    maxNgramSize?: number;
    /** 关键词之间的连接符，默认单个空格。 */
    separator?: string;
    /**
     * title 拼接的**最少字符数**（目标长度），默认 100。
     *
     * 语义：按关键词边界依次累加长度，一旦累计达到或超过该值，
     * **当前这个关键词仍然被加入**，然后终止拼接。
     * 因此实际返回的 title 长度会 >= maxLength，超出的部分由最后一个
     * 被加入的关键词长度决定。
     *
     * 若所有关键词加完仍未达到 maxLength，则返回全部关键词。
     * <= 0 表示不限制（直接 join 全部）。
     */
    maxLength?: number;
}

type EffectiveFtsTokenizer = ReturnType<typeof resolveFtsTokenizer>["effective"];
type LanceTokenizeOptions = NonNullable<
    Parameters<LanceRuntime["tokenize"]>[1]
>;

function toTokenizeOptions(
    tokenizer: EffectiveFtsTokenizer,
): LanceTokenizeOptions {
    const baseTokenizer = tokenizer === "jieba" ? "jieba/default" : tokenizer;
    return { baseTokenizer } as LanceTokenizeOptions;
}

async function tokenizeForTitle(
    lance: LanceRuntime,
    text: string,
    tokenizer: EffectiveFtsTokenizer,
): Promise<unknown[]> {
    try {
        return await lance.tokenize(text, toTokenizeOptions(tokenizer));
    } catch (error) {
        if (tokenizer !== "jieba") {
            throw error;
        }

        Logger.warn(
            "[NLP] 使用 jieba tokenizer 分词失败，回退到 icu。",
            error,
        );
        return await lance.tokenize(text, toTokenizeOptions("icu"));
    }
}

function extractTokenText(token: unknown): string | null {
    if (typeof token === "string") {
        return token.length > 0 ? token : null;
    }

    if (typeof token !== "object" || token === null) {
        return null;
    }

    const record = token as Record<string, unknown>;
    for (const key of ["token", "text", "word", "term", "value"] as const) {
        const value = record[key];
        if (typeof value === "string" && value.length > 0) {
            return value;
        }
    }

    return null;
}

function joinTokenTexts(tokens: readonly unknown[]): string {
    const parts: string[] = [];

    for (const token of tokens) {
        const text = extractTokenText(token);
        if (text && text.trim().length > 0) {
            parts.push(text);
        }
    }

    return parts.join(" ");
}

function normalizePositiveInteger(
    value: number | undefined,
    fallback: number,
): number {
    if (value === undefined) {
        return fallback;
    }

    const normalized = Math.floor(value);
    return Number.isFinite(normalized) && normalized > 0
        ? normalized
        : fallback;
}

function normalizeTargetLength(value: number | undefined): number {
    if (value === undefined || !Number.isFinite(value)) {
        return DEFAULT_TITLE_TARGET_LENGTH;
    }

    return Math.floor(value);
}

/**
 * 按关键词边界拼接 title，直到累计长度达到 `minLength` 为止。
 *
 * 效率说明：先用一次 O(n) 扫描确定要保留到哪个关键词为止（endIndex），
 * 再一次性 `slice(0, endIndex).join(separator)`。避免在循环里反复字符串
 * 拼接（`${a}${b}${c}` 会不断新建字符串并复制已有内容，复杂度退化为 O(n·m)）。
 *
 * 规则：
 * - 依次累加关键词长度（不含连接符的前缀）；
 * - 一旦累计长度 >= `minLength`，**当前这个关键词仍被计入**（endIndex = i + 1），
 *   然后 break —— 这是“终止条件”；
 * - 所有关键词加完仍不达 `minLength`，就返回全部；
 * - `minLength <= 0` 表示不限制，直接 join 全部。
 */
function buildTitle(
    keywords: readonly string[],
    separator: string,
    minLength: number,
): string {
    if (keywords.length === 0) {
        return "";
    }

    if (minLength <= 0) {
        return keywords.join(separator);
    }

    const sepLen = separator.length;
    let totalLen = 0;
    let endIndex = 0;

    for (let i = 0; i < keywords.length; i++) {
        totalLen += keywords[i].length + (i === 0 ? 0 : sepLen);
        endIndex = i + 1;
        if (totalLen >= minLength) {
            break;
        }
    }

    return keywords.slice(0, endIndex).join(separator);
}

/**
 * 通过 LanceDB 的 FTS tokenizer 预处理文本，再用 YAKE 提取关键词并拼成标题。
 *
 * 先分词再交给 YAKE，是为了兼容中文等没有空格分隔的语言：yake-ts 本身不做
 * CJK 分词，而 LanceDB 的 jieba / icu tokenizer 已经具备该能力。分词解决的是
 * “怎么切”，但不解决“虚词过滤”；所以这里把中英文两套 stopwords 合并后传给
 * YAKE，让中文的 `的` / `了` / `是` 与英文的 `the` / `of` 一并被边界修剪和
 * 降权（见文件顶部 `STOPWORDS` 的注释）。
 *
 * 返回的 title 目标长度默认 >= 100 个字符（可传 `maxLength` 覆盖；
 * 语义见 `GetTitleOptions.maxLength` —— 是“最少字符数”，达到即停止，
 * 当前词仍被加入，所以实际长度会略超目标，超出量由最后一个词决定）。
 *
 * 该函数**永不抛异常**：任何内部异常都会被捕获，降级为返回源文本前 100 个
 * 字符，并通过 `Logger.warn` 上报。
 */
export async function getTitle(
    text: string,
    options: GetTitleOptions = {},
): Promise<string> {
    try {
        const source = text.trim();
        if (!source) {
            return "";
        }

        // 必须先获取运行时：它会加载 LANCE_LANGUAGE_MODEL_HOME，并完成 jieba 探测。
        const lance = await getLanceRuntime();
        const { effective } = resolveFtsTokenizer();

        const tokens = await tokenizeForTitle(lance, source, effective);
        const segmented = joinTokenTexts(tokens);
        if (!segmented) {
            return "";
        }

        const keywords = extractKeywords(segmented, {
            limit: normalizePositiveInteger(
                options.limit,
                DEFAULT_TITLE_KEYWORD_LIMIT,
            ),
            maxNgramSize: normalizePositiveInteger(
                options.maxNgramSize,
                DEFAULT_MAX_NGRAM_SIZE,
            ),
            stopwords: STOPWORDS,
        });

        const keywordList = keywords
            .map(({ keyword }) => keyword.trim())
            .filter((keyword) => keyword.length > 0);

        return buildTitle(
            keywordList,
            options.separator ?? " ",
            normalizeTargetLength(options.maxLength),
        );
    } catch (error) {
        Logger.warn(
            "[NLP] getTitle 执行失败，回退为原始文本截断。",
            error,
        );
        return text.slice(0, DEFAULT_TITLE_TARGET_LENGTH);
    }
}
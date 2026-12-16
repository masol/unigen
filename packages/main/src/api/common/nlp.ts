// packages/main/src/api/common/nlp.ts
import { getTitle as getTitleImpl } from "$libs/utils/nlp/keyword.js";
import { os } from "@orpc/server";
import { z } from "zod";

/**
 * 根据输入文本提取关键词，组装为标题返回。
 *
 * 实现路径：LanceDB FTS tokenizer 分词（jieba / icu / simple）→ 空格拼接 → YAKE 关键词提取。
 * 默认返回 3 个关键词，以单个空格拼接；可通过 options 覆盖。
 * 输入文本为空时返回空字符串。
 */
const getTitle = os
    .input(
        z.object({
            text: z.string(),
            /** 最多保留的关键词数量，默认 3。 */
            limit: z.number().int().positive().optional(),
            /** YAKE 候选短语最大词数，默认 3。 */
            maxNgramSize: z.number().int().positive().optional(),
            /** 关键词之间的连接符，默认单个空格。 */
            separator: z.string().optional(),
        }),
    )
    .output(z.string())
    .handler(async ({ input }) => {
        return getTitleImpl(input.text, {
            limit: input.limit,
            maxNgramSize: input.maxNgramSize,
            separator: input.separator,
        });
    });

export default {
    getTitle,
};
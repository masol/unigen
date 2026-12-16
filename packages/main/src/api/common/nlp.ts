// packages/main/src/api/common/nlp.ts
import { getTitle as getTitleImpl } from "$libs/utils/nlp/keyword.js";
import { os } from "@orpc/server";
import { z } from "zod";

/**
 * 根据输入文本提取关键词，组装为标题返回。
 *
 * 实现路径：LanceDB FTS tokenizer 分词（jieba / icu / simple）→ 空格拼接 → YAKE 关键词提取。
 *
 * 默认最多保留 20 个关键词（`limit`）；默认拼接到“累计字符数 >= 100”（`maxLength`）
 * 后停止，因此实际长度会略超 100 字符，超出量由最后一个被加入的关键词决定。
 * 输入文本为空时返回空字符串。
 */
const getTitle = os
    .input(
        z.object({
            text: z.string(),
            /** 最多保留的关键词数量，默认 20。 */
            limit: z.number().int().positive().optional(),
            /** YAKE 候选短语最大词数，默认 3。 */
            maxNgramSize: z.number().int().positive().optional(),
            /** 关键词之间的连接符，默认单个空格。 */
            separator: z.string().optional(),
            /**
             * title 拼接的**最少字符数**（目标长度），默认 100。
             * 达到或超过该值即停止累加（当前关键词仍被加入）。
             * `<= 0` 表示不限制（直接 join 全部关键词）。
             * 语义详见 `keyword.ts` 中 `GetTitleOptions.maxLength` 注释。
             */
            maxLength: z.number().int().optional(),
        }),
    )
    .output(z.string())
    .handler(async ({ input }) => {
        return getTitleImpl(input.text, {
            limit: input.limit,
            maxNgramSize: input.maxNgramSize,
            separator: input.separator,
            maxLength: input.maxLength,
        });
    });

export default {
    getTitle,
};
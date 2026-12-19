// packages/main/src/libs/tooldb/tools/net/web_search.ts
import { webSearch } from "agent-webtool";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    query: z.string().min(1).describe("搜索关键词。"),
    limit: z
        .number()
        .int()
        .min(1)
        .max(30)
        .default(10)
        .describe("聚合后的最大结果数，1–30，默认 10。"),
    timeout_ms: z
        .number()
        .int()
        .positive()
        .max(120_000)
        .default(3_000)
        .describe("单引擎请求超时（毫秒），默认 3000。"),
    engines: z
        .array(z.enum(["baidu", "wechat", "toutiao", "duckduckgo"]))
        .optional()
        .describe("限制使用的搜索引擎，默认四个全用。"),
    time: z
        .enum(["day", "week", "month", "year"])
        .optional()
        .describe("时间范围过滤（引擎可能忽略）。"),
    site: z
        .string()
        .optional()
        .describe("限定站点域名（内部注入 site: 运算符）。"),
});

const searchResultSchema = z.object({
    title: z.string(),
    url: z.string(),
    snippet: z.string(),
    score: z.number().optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
});

const engineStatusSchema = z.object({
    engine: z.string(),
    status: z.string(),
    count: z.number().int().optional(),
    error: z.string().optional(),
});

const outputSchema = z.object({
    ok: z.literal(true),
    text: z.string(),
    results: z.array(searchResultSchema),
    engines: z.array(engineStatusSchema),
});

export type WebSearchInput = z.infer<typeof inputSchema>;
export type WebSearchOutput = z.infer<typeof outputSchema>;

export const webSearchTool: ToolDefinition<WebSearchInput, WebSearchOutput> = {
    name: "web_search",
    description:
        "多引擎并行网页搜索（百度 + 微信/搜狗 + 头条 + DuckDuckGo），自动去重、相关性过滤、RRF(k=60) 聚合排序；" +
        "返回 `text`（带 [n] 引用编号的可读列表）、`results`（结构化结果，含 title/url/snippet/score/meta）与 " +
        "`engines`（每个引擎的成功/失败/空结果状态，部分成功不会整体失败）。" +
        "用于获取资料、发现文档、跟踪时效性信息。" +
        "要读取某个具体页面正文请用 web_fetch；需要调用 API（POST/自定义头/请求体）请用 fetch；需要下载文件到本地请用 download。",
    inputSchema,
    outputSchema,
    execute: async ({ query, limit, timeout_ms, engines, time, site }) => {
        const res = await webSearch({
            query,
            limit,
            timeoutMs: timeout_ms,
            ...(engines ? { engines } : {}),
            ...(time ? { time } : {}),
            ...(site ? { site } : {}),
        });

        return {
            ok: true as const,
            text: res.text,
            results: res.results,
            engines: res.engines,
        };
    },
};
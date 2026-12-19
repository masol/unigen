// packages/main/src/libs/tooldb/tools/net/web_fetch.ts
import { getRunnerContextWithNull } from "$libs/project/controllers/tls.js";
import { webFetchResult } from "agent-webtool";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    url: z
        .url()
        .describe(
            "要获取的网页 URL。http 会自动升级为 https；内网/回环地址默认被 SSRF 防护拒绝（本地开发可设置环境变量 WEBTOOL_ALLOW_PRIVATE=1）。",
        ),
    format: z
        .enum(["markdown", "text", "html"])
        .default("markdown")
        .describe(
            "输出格式：markdown（推荐，正文抽取后转换）、text（纯文本）、html（原始 HTML）。",
        ),
    max_bytes: z
        .number()
        .int()
        .positive()
        .max(10 * 1024 * 1024)
        .default(200_000)
        .describe("输出文本按字节截断的上限，默认 200000。"),
    timeout_ms: z
        .number()
        .int()
        .positive()
        .max(120_000)
        .default(30_000)
        .describe("请求超时（毫秒），默认 30000。"),
});

const outputSchema = z.object({
    ok: z.literal(true),
    url: z.string(),
    finalUrl: z.string(),
    status: z.number().int(),
    contentType: z.string().optional(),
    title: z.string().optional(),
    format: z.string(),
    text: z.string(),
    truncated: z.boolean(),
    redirect: z
        .object({
            from: z.string(),
            to: z.string(),
            status: z.number().int(),
        })
        .optional(),
});

export type WebFetchInput = z.infer<typeof inputSchema>;
export type WebFetchOutput = z.infer<typeof outputSchema>;

export const webFetchTool: ToolDefinition<WebFetchInput, WebFetchOutput> = {
    name: "web_fetch",
    description:
        "抓取网页并返回可读内容（默认 markdown，已抽取 article/main 等正文节点并去除导航/页脚噪声）。" +
        "内置 SSRF 防护、HTTP→HTTPS 升级、字符集识别（GBK/GB2312 不再乱码）、15 分钟 LRU 缓存；" +
        "跨主机重定向不会被自动跟随，而是返回 redirect 字段，需要再调用一次以跟随。" +
        "用于阅读网页、文章、在线文档。" +
        "需要调用 API（POST/自定义头/请求体）请用 fetch；需要下载文件到本地请用 download。",
    inputSchema,
    outputSchema,
    execute: async ({ url, format, max_bytes, timeout_ms }) => {
        const ctx = getRunnerContextWithNull();
        const res = await webFetchResult(
            {
                url,
                format,
                maxBytes: max_bytes,
                timeoutMs: timeout_ms,
            },
            {
                signal: ctx?.signal,
            },
        );

        return {
            ok: true as const,
            url: res.url,
            finalUrl: res.finalUrl,
            status: res.status,
            contentType: res.contentType,
            title: res.title,
            format: res.format,
            text: res.text,
            truncated: res.truncated,
            redirect: res.redirect,
        };
    },
};
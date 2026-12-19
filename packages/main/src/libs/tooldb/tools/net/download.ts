// packages/main/src/libs/tooldb/tools/net/download.ts
import { download } from "$libs/loader/downloader.js";
import { getRunnerContextWithNull } from "$libs/project/controllers/tls.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { toPreferredPath } from "../path-utils.js";
import { resolveWritePathWithPermission } from "../permit-util.js";

const inputSchema = z.object({
    urls: z
        .array(z.url())
        .min(1)
        .describe("候选下载 URL 列表，按优先级排序；一个失败自动尝试下一个。"),
    save_path: z
        .string()
        .trim()
        .min(1)
        .describe("保存路径（相对于项目目录），会自动拼接为全路径。"),
    force: z
        .boolean()
        .default(false)
        .describe(
            "是否忽略已有文件强制重新下载。默认 false（已有文件会复用/断点续传）。",
        ),
});

const outputSchema = z.object({
    ok: z.literal(true),
    savePath: z.string(),
    saveAbsolutePath: z.string(),
    size: z.number().int().nonnegative(),
    url: z.string(),
    reused: z.boolean(),
    backend: z.enum(["fetch", "aria2"]),
});

export type DownloadInput = z.infer<typeof inputSchema>;
export type DownloadOutput = z.infer<typeof outputSchema>;

function isGithubUrl(url: string): boolean {
    try {
        return new URL(url).hostname.toLowerCase() === "github.com";
    } catch {
        return false;
    }
}

export const downloadTool: ToolDefinition<DownloadInput, DownloadOutput> = {
    name: "download",
    description:
        "将文件从网络下载到本地项目目录。支持多候选 URL（按顺序尝试）、断点续传、" +
        "GitHub 代理加速、HTML 拦截页检测、aria2 加速（如可用）。" +
        "用于保存二进制文件（安装包、归档、媒体、模型权重等）或大文件。" +
        "要查看网页内容（文章、文档）请用 web_fetch；要调用 API 请用 fetch。",
    inputSchema,
    outputSchema,
    execute: async ({ urls, save_path, force }) => {
        const ctx = getRunnerContextWithNull();
        const saveAbs = await resolveWritePathWithPermission(save_path);
        const isGithub = urls.some(isGithubUrl);

        const res = await download({
            sources: urls.map((url) => ({ url })),
            savePath: saveAbs,
            skipExisting: !force,
            signal: ctx?.signal,
            isGithub,
            backend: "auto",
        });

        return {
            ok: true as const,
            savePath: toPreferredPath(res.savePath),
            saveAbsolutePath: res.savePath,
            size: res.size,
            url: res.url,
            reused: res.reused,
            backend: res.backend,
        };
    },
};
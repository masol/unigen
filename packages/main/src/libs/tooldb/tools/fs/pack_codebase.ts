// packages/main/src/libs/tooldb/tools/fs/pack_codebase.ts
import {
    formatBytes,
    packCodebase,
} from "$libs/utils/packcode.js";
import { promises as fs } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { toProjectRelative } from "../path-utils.js";
import { mapEffectiveChildPath, resolveReadPathVfs } from "./target-cmd-vfs.js";

const inputSchema = z.object({
    path: z
        .string()
        .trim()
        .optional()
        .default(".")
        .describe(
            "要扫描的目录（实际扫描入口）。**cwd 是项目根目录**：优先传相对项目根目录的路径；" +
            "`.` 或空串视作项目根目录本身。",
        ),
    projectRoot: z
        .string()
        .trim()
        .optional()
        .describe(
            "打包结果中文件路径的计算基准目录（即 AI 所见的“项目根目录”）。" +
            "默认等于项目根目录（cwd）；当 path 指向项目内的子目录时，" +
            "文件路径会自动相对于项目根目录展示，**通常无需传入**。" +
            "仅当希望文件路径相对另一定义下的“项目根”时才显式指定。",
        ),
    patterns: z
        .array(z.string().trim().min(1))
        .optional()
        .describe(
            "相对 path 的 glob 列表，决定打包哪些文件。**默认 ['**/*.md']**。" +
            "需要扫描源码/全量时显式传 ['**/*']（二进制与超大文件会被自动过滤）。",
        ),
    ignore: z
        .array(z.string().trim().min(1))
        .optional()
        .describe(
            "在默认忽略基线（node_modules/.git/dist/build 等）上额外忽略的 glob；不读取 .gitignore。",
        ),
    instructions: z
        .string()
        .trim()
        .optional()
        .describe(
            "附加在 <file_summary> 头部的自定义指令，供模型作为分析提示。",
        ),
    maxFileBytes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            "单文件体积上限（字节），超过的文件会被跳过并在输出开头列出。默认 512 KB。",
        ),
    maxTotalBytes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            "打包结果累计体积上限（字节）。若加入某文件会超过该上限，则跳过该文件，" +
            "并继续尝试后续可放入的文件。默认 1 MiB。用于防止模型上下文被撑爆。",
        ),
    dot: z
        .boolean()
        .optional()
        .default(false)
        .describe(
            "是否包含点开头的隐藏文件/目录（如 .eslintrc、.github）。默认 false。" +
            "node_modules 与 .git 始终忽略，不受此开关影响。",
        ),
});

const skippedSchema = z.object({
    path: z.string().describe("相对项目根目录的路径。"),
    bytes: z.number().int().nonnegative(),
    reason: z.string().describe("跳过原因（超限/非文本/读取失败等）。"),
});

const outputSchema = z.object({
    rootPath: z.string().describe("实际扫描的绝对路径。"),
    projectRootPath: z
        .string()
        .describe(
            "打包结果中文件路径的计算基准绝对路径（AI 视角下的项目根目录）。",
        ),
    relativeRootPath: z
        .string()
        .optional()
        .describe("扫描目录相对项目根目录的路径；目录在项目根目录外时省略。"),
    fileCount: z
        .number()
        .int()
        .nonnegative()
        .describe("成功打包的文件数量。"),
    totalBytes: z
        .number()
        .int()
        .nonnegative()
        .describe("成功打包文件的字节总和。"),
    hasSkipped: z
        .boolean()
        .describe("是否跳过了文件（超限/非文本/读取失败）。"),
    skipped: z.array(skippedSchema).describe("被跳过的文件列表。"),
    content: z
        .string()
        .describe(
            "Repomix 风格的 XML 打包字符串，文件路径相对项目根目录，" +
            "稍后会被注入模型上下文。",
        ),
});

type PackCodebaseInput = z.infer<typeof inputSchema>;
type PackCodebaseOutput = z.infer<typeof outputSchema>;

export const packCodebaseToolDef: ToolDefinition<
    PackCodebaseInput,
    PackCodebaseOutput
> = {
    name: "pack_codebase",
    description:
        "把一个代码仓库目录打包成类似 Repomix 的 XML 字符串（含 <file_summary>、" +
        "<directory_structure>、<files>）。**cwd 是项目根目录**：" +
        "path 是实际扫描入口，projectRoot 是打包内文件路径的计算基准" +
        "（即 AI 视角下的项目根目录，默认等于项目根目录本身）。" +
        "扫描子目录时（如 path='src'），文件路径会自动相对于项目根目录展示，" +
        "通常无需手动设置 projectRoot。" +
        "**默认 patterns 是 ['**/*.md']**，面向文档/源码混合仓库；" +
        "全量扫描请显式传 patterns=['**/*']。" +
        "二进制与超大文件会被跳过，并在输出开头以文本清单形式提示。" +
        "打包内容不会以 JSON 包装返回——它会作为纯文本直接注入模型上下文。",
    inputSchema,
    outputSchema,
    execute: async ({
        path: rawPath,
        projectRoot: rawProjectRoot,
        patterns,
        ignore,
        instructions,
        maxFileBytes,
        maxTotalBytes,
        dot,
    }) => {
        const trimmed = (rawPath ?? ".").trim() || ".";
        const scan = resolveReadPathVfs(trimmed);
        const scanRootPath = scan.effectiveAbsolutePath;
        const displayScanRootPath = scan.displayAbsolutePath;

        const scanStat = await fs.stat(scanRootPath);
        if (!scanStat.isDirectory()) {
            throw new Error(`扫描路径不是目录: ${scanRootPath}`);
        }

        let displayProjectRootPath: string;
        if (rawProjectRoot) {
            const projectRoot = resolveReadPathVfs(rawProjectRoot);
            displayProjectRootPath = projectRoot.displayAbsolutePath;

            const projectRootStat = await fs.stat(projectRoot.effectiveAbsolutePath);
            if (!projectRootStat.isDirectory()) {
                throw new Error(`项目根目录不是目录: ${projectRoot.effectiveAbsolutePath}`);
            }
        } else {
            const defaultProjectRoot = resolveReadPathVfs(".");
            // 扫描目录严格位于项目根之下 → 用项目根，让相对路径清晰；
            // 否则（项目根本身 / 项目外）回退到扫描目录本身，避免 `../`.
            displayProjectRootPath = isStrictlyInside(
                defaultProjectRoot.displayAbsolutePath,
                displayScanRootPath,
            )
                ? defaultProjectRoot.displayAbsolutePath
                : displayScanRootPath;
        }

        const result = await packCodebase(scanRootPath, displayProjectRootPath, {
            patterns: patterns && patterns.length > 0 ? patterns : undefined,
            ignore,
            instructions,
            maxFileBytes,
            maxTotalBytes,
            dot,
            displayPathForFile: (absPath) =>
                mapEffectiveChildPath(
                    absPath,
                    scanRootPath,
                    displayScanRootPath,
                ),
        });

        const relativeRootPath = toProjectRelative(displayScanRootPath) ?? undefined;

        const skipped = result.files
            .filter((f): f is typeof f & { skippedReason: string } =>
                Boolean(f.skippedReason),
            )
            .map((f) => ({
                path: f.path,
                bytes: f.bytes,
                reason: f.skippedReason,
            }));

        return {
            rootPath: displayScanRootPath,
            projectRootPath: displayProjectRootPath,
            ...(relativeRootPath ? { relativeRootPath } : {}),
            fileCount: result.fileCount,
            totalBytes: result.totalBytes,
            hasSkipped: skipped.length > 0,
            skipped,
            content: result.content,
        };
    },

    toModelOutput: async ({ output }) => {
        const sameRoot = output.rootPath === output.projectRootPath;

        const scanLabel = output.relativeRootPath
            ? `${output.relativeRootPath}（绝对路径: ${output.rootPath}）`
            : output.rootPath;

        const headerLines: string[] = [
            sameRoot
                ? `代码仓库打包完成: 项目根目录 ${output.projectRootPath}`
                : `代码仓库打包完成: 项目根目录 ${output.projectRootPath}；扫描入口 ${scanLabel}`,
            `成功打包 ${output.fileCount} 个文件，共 ${formatBytes(output.totalBytes)}。`,
        ];
        if (!sameRoot) {
            headerLines.push(
                `下方 <file> 与 <directory_structure> 中的路径均相对于项目根目录。`,
            );
        }
        if (output.hasSkipped) {
            headerLines.push(
                `另外 ${output.skipped.length} 个文件被跳过（超限/非文本/读取失败），清单如下（路径均相对于项目根目录）：`,
            );
            for (const s of output.skipped) {
                headerLines.push(
                    `  - ${s.path}（${formatBytes(s.bytes)}）：${s.reason}`,
                );
            }
        }

        return {
            type: "content",
            value: [
                { type: "text", text: headerLines.join("\n") },
                { type: "text", text: output.content },
            ],
        };
    },
};

function isStrictlyInside(parentPath: string, childPath: string): boolean {
    const rel = relative(parentPath, childPath);
    if (rel === "") return false; // 同一路径
    if (isAbsolute(rel)) return false; // 跨盘符等
    if (rel === "..") return false;
    if (rel.startsWith(".." + sep)) return false;
    return true;
}
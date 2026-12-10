// packages/main/src/libs/tooldb/tools/copy.ts
import { cp, lstat, mkdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, relative } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { toProjectRelative } from "../path-utils.js";
import { requirePermission } from "../permit-util.js";
import { resolveReadPathVfs, resolveWritePathVfs } from "./target-cmd-vfs.js";

const inputSchema = z.object({
    source: z
        .string()
        .trim()
        .min(1)
        .describe(
            "源路径。优先传相对 项目目录 的路径；只有读取 项目目录 外内容时才建议传绝对路径。" +
            "源为目录时会自动递归拷贝。",
        ),
    destination: z
        .string()
        .trim()
        .min(1)
        .describe(
            "目标路径。严格限制在 项目目录 内：优先传相对 项目目录 路径；" +
            "绝对路径必须位于 项目目录 内。禁止 `..` 逃逸 项目目录。",
        ),
    overwrite: z
        .boolean()
        .default(true)
        .describe(
            "目标已存在时是否覆盖/合并。默认 true；false 时目标已存在会直接报错。",
        ),
    move: z
        .boolean()
        .default(false)
        .describe(
            "true 时移动/重命名：拷贝成功后删除源。默认为 false（纯拷贝）。",
        ),
});

const outputSchema = z.object({
    source: z.string().describe("源路径；项目目录 内显示相对路径，项目目录 外显示绝对路径。"),
    sourceAbsolutePath: z.string(),
    destination: z.string().describe("目标路径；项目目录 内显示相对路径。"),
    destinationAbsolutePath: z.string(),
    type: z.enum(["file", "directory", "symlink", "other"]),
    overwritten: z.boolean().describe("写入前目标是否已存在。"),
    moved: z.boolean().describe("是否执行了移动（move=true 且已删除源）。"),
});

export type CopyInput = z.infer<typeof inputSchema>;
export type CopyOutput = z.infer<typeof outputSchema>;

async function pathExists(p: string): Promise<boolean> {
    try {
        await lstat(p);
        return true;
    } catch {
        return false;
    }
}

export const copyTool: ToolDefinition<CopyInput, CopyOutput> = {
    name: "copy",
    description:
        "拷贝或移动文件/目录。**cwd 是项目目录**：source 优先传相对 项目目录 路径，" +
        "绝对路径仅在读取 项目目录 外内容时使用；destination 被严格限制在 项目目录 内，" +
        "绝对路径必须位于 项目目录 内。目录会自动递归拷贝。默认覆盖/合并已存在目标；" +
        "overwrite=false 时目标存在即报错。move=true 时拷贝成功后删除源（重命名/移动）。",
    inputSchema,
    outputSchema,
    execute: async ({ source, destination, overwrite, move }) => {
        const srcResolved = resolveReadPathVfs(source);
        const destResolved = await resolveWritePathVfs(destination);

        const src = srcResolved.effectiveAbsolutePath;
        const dest = destResolved.effectiveAbsolutePath;
        const displaySrc = srcResolved.displayAbsolutePath;
        const displayDest = destResolved.displayAbsolutePath;

        const sourceStat = await lstat(src);
        const destExists = await pathExists(dest);

        if (src === dest) {
            return {
                source: srcResolved.displayPath,
                sourceAbsolutePath: displaySrc,
                destination: destResolved.displayPath,
                destinationAbsolutePath: displayDest,
                type: sourceStat.isDirectory()
                    ? "directory"
                    : sourceStat.isFile()
                        ? "file"
                        : sourceStat.isSymbolicLink()
                            ? "symlink"
                            : "other",
                overwritten: destExists,
                moved: false,
            };
        }

        if (destExists && !overwrite) {
            throw new Error(
                `目标已存在且 overwrite=false，已拒绝覆盖: ${destination}`,
            );
        }

        if (sourceStat.isDirectory()) {
            const rel = relative(src, dest);
            if (
                rel === "" ||
                (!rel.startsWith("..") && !isAbsolute(rel))
            ) {
                throw new Error("目标目录不能位于源目录内部。");
            }
        }

        // move=true 会 rm(src)，因此当 src 位于项目目录外时，这实际是一次
        // “写入/删除项目外路径”的操作，必须先获得「全部权限」。
        // 纯拷贝（move=false）不修改源，不受此限制。
        //
        // 注意：VFS 重定向后，displaySrc 可能仍在项目内，但 src 已被重定向到
        // 项目外；因此这里同时检查 displaySrc 与 effective src。
        if (
            move &&
            (toProjectRelative(displaySrc) === null || toProjectRelative(src) === null)
        ) {
            const approved = await requirePermission(
                "all",
                `移动项目目录外的文件（会删除源）: ${displaySrc}`,
                {
                    title: "需要「全部权限」",
                    destructive: true,
                },
            );
            if (!approved) {
                throw new Error(
                    `源位于项目目录外且 move=true，未获得「全部权限」，已拒绝: ${source}`,
                );
            }
        }

        await mkdir(dirname(dest), { recursive: true });

        await cp(src, dest, {
            recursive: true,
            force: overwrite,
            errorOnExist: !overwrite,
            preserveTimestamps: true,
            dereference: false,
        });

        if (move) {
            await rm(src, {
                recursive: sourceStat.isDirectory(),
                force: false,
                maxRetries: 2,
            });
        }

        const type: "file" | "directory" | "symlink" | "other" =
            sourceStat.isDirectory()
                ? "directory"
                : sourceStat.isFile()
                    ? "file"
                    : sourceStat.isSymbolicLink()
                        ? "symlink"
                        : "other";

        return {
            source: srcResolved.displayPath,
            sourceAbsolutePath: displaySrc,
            destination: destResolved.displayPath,
            destinationAbsolutePath: displayDest,
            type,
            overwritten: destExists,
            moved: move,
        };
    },
};
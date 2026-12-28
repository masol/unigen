// packages/main/src/libs/tooldb/tools/edit_file.ts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";
import { resolveWritePathVfs } from "./target-cmd-vfs.js";

const replacementSchema = z.object({
    old_text: z
        .string()
        .min(1)
        .describe("精确匹配文本（含换行/缩进）。"),
    new_text: z
        .string()
        .default("")
        .describe("替换文本；空字符串表示删除 old_text。"),
    occurrence: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("替换第几次出现（从 1 开始）。省略时 old_text 必须唯一。"),
    replace_all: z
        .boolean()
        .optional()
        .describe("为 true 时替换所有非重叠出现；与 occurrence 互斥。"),
});

const inputSchema = z
    .object({
        path: z
            .string()
            .trim()
            .min(1)
            .describe(
                "文件路径，限制在项目目录内；优先相对路径，绝对路径也必须在项目目录内。" +
                "文件不存在时，仅当未提供 replacements 且提供 append_text 才创建。",
            ),
        replacements: z
            .array(replacementSchema)
            .min(1)
            .max(50)
            .optional()
            .describe(
                "精确替换列表，基于原始文件内容计算；多个替换不得重叠。" +
                "与 append_text 至少提供一个。文件不存在时不可用。",
            ),
        append_text: z
            .string()
            .min(1)
            .optional()
            .describe(
                "追加到文件末尾，在所有替换之后执行。" +
                "文件不存在时，仅当未提供 replacements 且提供本字段才创建新文件。",
            ),
    })
    .refine(
        (v) => v.replacements !== undefined || v.append_text !== undefined,
        {
            message: "至少提供 replacements 或 append_text。",
            path: ["replacements"],
        },
    );

const changeSchema = z.object({
    oldText: z.string(),
    newText: z.string(),
    occurrence: z.number().int().positive().optional(),
    occurrences: z.number().int().describe("old_text 在原始文件中的出现次数。"),
});

const outputSchema = z.object({
    path: z.string().describe("项目目录 内显示相对路径。"),
    absolutePath: z.string(),
    bytesBefore: z.number().int().nonnegative(),
    bytesWritten: z.number().int().nonnegative(),
    changes: z.array(changeSchema),
    appendedBytes: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("append_text 追加的 UTF-8 字节数；未追加时省略。"),
});

export type EditFileInput = z.infer<typeof inputSchema>;
export type EditFileOutput = z.infer<typeof outputSchema>;

interface Edit {
    from: number;
    to: number;
    newText: string;
}

function lineNumberAt(text: string, index: number): number {
    let line = 1;
    for (let i = 0; i < index; i++) {
        if (text.charCodeAt(i) === 10) line++;
    }
    return line;
}

function describePositions(text: string, positions: number[]): string {
    const lines = positions.slice(0, 5).map((pos) => lineNumberAt(text, pos));
    const suffix = positions.length > 5 ? ` 等 ${positions.length} 处` : "";
    return `行 ${lines.join(", ")}${suffix}`;
}

function isEnoent(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "ENOENT"
    );
}

async function readTextIfExists(
    absPath: string,
): Promise<{ text: string; exists: boolean }> {
    try {
        return { text: await readFile(absPath, "utf8"), exists: true };
    } catch (error) {
        if (isEnoent(error)) {
            return { text: "", exists: false };
        }
        throw error;
    }
}

export const editFileTool: ToolDefinition<EditFileInput, EditFileOutput> = {
    name: "edit_file",
    description:
        "精确替换/追加编辑文件。cwd 是项目目录，path 优先相对路径。" +
        "replacements 基于原始内容计算，可多个但不得重叠；old_text 必须完全匹配。" +
        "若 old_text 出现多次，必须用 occurrence 指定第几次或用 replace_all 替换全部，否则报错。" +
        "append_text 在所有替换后追加。" +
        "文件不存在时：仅当未提供 replacements 且提供 append_text 才创建；否则报错。" +
        "先校验全部替换再写盘。",
    inputSchema,
    outputSchema,
    execute: async ({ path, replacements, append_text }) => {
        const resolved = await resolveWritePathVfs(path);
        const absPath = resolved.effectiveAbsolutePath;

        const { text: original, exists } = await readTextIfExists(absPath);

        if (!exists) {
            const hasReplacements = (replacements?.length ?? 0) > 0;

            if (hasReplacements) {
                throw new Error(
                    `文件不存在，不能执行 replacements（old_text 无法匹配）: ${resolved.displayPath}`,
                );
            }

            if (append_text === undefined) {
                throw new Error(
                    `文件不存在，且未提供 append_text，无法创建空文件: ${resolved.displayPath}`,
                );
            }
        }

        const edits: Edit[] = [];
        const changes: z.infer<typeof changeSchema>[] = [];

        for (const r of replacements ?? []) {
            const positions: number[] = [];
            let idx = original.indexOf(r.old_text);
            while (idx !== -1) {
                positions.push(idx);
                idx = original.indexOf(r.old_text, idx + r.old_text.length);
            }

            const occurrences = positions.length;
            if (occurrences === 0) {
                throw new Error(
                    `old_text 未找到: ${JSON.stringify(r.old_text)}`,
                );
            }

            if (r.replace_all) {
                if (r.occurrence !== undefined) {
                    throw new Error(
                        "replace_all 与 occurrence 不能同时使用: " +
                        JSON.stringify(r.old_text.slice(0, 80)),
                    );
                }

                for (const pos of positions) {
                    edits.push({
                        from: pos,
                        to: pos + r.old_text.length,
                        newText: r.new_text,
                    });
                }
                changes.push({
                    oldText: r.old_text,
                    newText: r.new_text,
                    occurrences,
                });
                continue;
            }

            const targetIndex = r.occurrence ?? 1;
            if (r.occurrence === undefined && occurrences > 1) {
                throw new Error(
                    `old_text 出现 ${occurrences} 次（${describePositions(original, positions)}），` +
                    "必须用 occurrence 指定替换第几次，或用 replace_all 替换全部: " +
                    JSON.stringify(r.old_text.slice(0, 80)),
                );
            }
            if (targetIndex > occurrences) {
                throw new Error(
                    `occurrence=${targetIndex} 超出实际出现次数 ${occurrences}（${describePositions(original, positions)}）: ` +
                    JSON.stringify(r.old_text.slice(0, 80)),
                );
            }

            const pos = positions[targetIndex - 1]!;
            edits.push({
                from: pos,
                to: pos + r.old_text.length,
                newText: r.new_text,
            });
            changes.push({
                oldText: r.old_text,
                newText: r.new_text,
                ...(r.occurrence ? { occurrence: r.occurrence } : {}),
                occurrences,
            });
        }

        edits.sort((a, b) => a.from - b.from);
        for (let i = 1; i < edits.length; i++) {
            if (edits[i - 1]!.to > edits[i]!.from) {
                throw new Error("replacements 存在重叠，无法安全替换。");
            }
        }

        let content = original;
        for (let i = edits.length - 1; i >= 0; i--) {
            const e = edits[i]!;
            content =
                content.slice(0, e.from) + e.newText + content.slice(e.to);
        }

        const appendedBytes =
            append_text !== undefined
                ? Buffer.byteLength(append_text, "utf8")
                : undefined;
        if (append_text !== undefined) {
            content += append_text;
        }

        const bytesBefore = Buffer.byteLength(original, "utf8");
        const bytesWritten = Buffer.byteLength(content, "utf8");

        await mkdir(dirname(absPath), { recursive: true });
        await writeFile(absPath, content, "utf8");

        return {
            path: resolved.displayPath,
            absolutePath: resolved.displayAbsolutePath,
            bytesBefore,
            bytesWritten,
            changes,
            ...(appendedBytes !== undefined ? { appendedBytes } : {}),
        };
    },
};
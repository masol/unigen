// packages/main/src/libs/toolspec/programmatic/nodejs.runtime.ts
//
// Node.js 的代码级后处理（JSON 无法表达的部分）。
//
// 保留原因：
//   - 官方 macOS/Linux tar.gz 中的 `bin/npm` / `bin/npx` / `bin/corepack`
//     是符号链接，指向 `lib/node_modules/...`。若解压器未恢复，`resolveNpmCommand`
//     需要兜底重建；
//   - 这段逻辑依赖 Node.js 归档的固定布局，不能通用化到所有工具。

import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import type { PostExtractContext } from "../../coderuntime/types.js";

const UNIX_NPM_SYMLINKS = [
    {
        link: "bin/npm",
        target: "../lib/node_modules/npm/bin/npm-cli.js",
        absoluteTarget: "lib/node_modules/npm/bin/npm-cli.js",
    },
    {
        link: "bin/npx",
        target: "../lib/node_modules/npm/bin/npx-cli.js",
        absoluteTarget: "lib/node_modules/npm/bin/npx-cli.js",
    },
    {
        link: "bin/corepack",
        target: "../lib/node_modules/corepack/dist/corepack.js",
        absoluteTarget: "lib/node_modules/corepack/dist/corepack.js",
    },
] as const;

async function pathExists(p: string): Promise<boolean> {
    return fs.access(p).then(() => true, () => false);
}

/** Unix 归档需要符号链接支持；Windows 的 zip 中是真实文件。 */
export function nodejsGetExtractAllowSymlinks(
    platform: NodeJS.Platform,
    _arch: NodeJS.Architecture,
): boolean {
    return platform !== "win32";
}

export async function nodejsApplyPostExtract(
    ctx: PostExtractContext,
): Promise<void> {
    if (process.platform === "win32") return;

    for (const entry of UNIX_NPM_SYMLINKS) {
        if (ctx.signal?.aborted) return;

        const linkPath = join(ctx.rootDir, entry.link);
        const targetPath = join(ctx.rootDir, entry.absoluteTarget);
        try {
            if (!(await pathExists(targetPath))) {
                Logger.warn(
                    `[toolspec:nodejs] 归档缺少符号链接目标：${targetPath}；跳过 ${entry.link}。`,
                );
                continue;
            }
            if (await pathExists(linkPath)) continue;

            await fs.mkdir(dirname(linkPath), { recursive: true });
            await fs.symlink(entry.target, linkPath);
            Logger.warn(
                `[toolspec:nodejs] 兜底：解压阶段未恢复符号链接，已手动创建 ${entry.link} -> ${entry.target}`,
            );
        } catch (error) {
            Logger.warn(
                `[toolspec:nodejs] 恢复符号链接失败 ${entry.link}：${error instanceof Error ? error.message : String(error)
                }；工具层将回退到直接执行 npm-cli.js。`,
            );
        }
    }
}
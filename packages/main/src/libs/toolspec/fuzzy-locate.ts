// packages/main/src/libs/toolspec/fuzzy-locate.ts
//
// 通用「解压后递归定位可执行文件」实现（BFS，限深限条目）。
//
// 单独成文件的原因：
//   - 之前这段实现在 ffmpeg 引擎里，节点工程的内聚性要求"与 ffmpeg 无关
//     的通用能力"不应该依附于 ffmpeg；b) 其它需要 locate 的工具可能复用它；
//   - 独立后可以被单测直接调用。

import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";

const MAX_DEPTH = 4;
const MAX_ENTRIES = 20_000;

export async function fuzzyLocate(
    rootDir: string,
    binaryName: string,
    signal?: AbortSignal,
): Promise<string | null> {
    const expected = process.platform === "win32"
        ? binaryName.toLowerCase()
        : binaryName;

    let visited = 0;
    let level: string[] = [rootDir];

    for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth += 1) {
        const nextLevel: string[] = [];

        for (const dir of level) {
            if (signal?.aborted) return null;
            let entries;
            try {
                entries = await fs.readdir(dir, { withFileTypes: true });
            } catch (error) {
                Logger.warn(
                    `[toolspec] 定位 ${binaryName} 时无法读取 ${dir}：${error instanceof Error ? error.message : String(error)
                    }`,
                );
                continue;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                visited += 1;
                if (visited > MAX_ENTRIES) {
                    Logger.warn(
                        `[toolspec] 定位 ${binaryName} 已扫描 ${MAX_ENTRIES} 个条目，放弃扫描。`,
                    );
                    return null;
                }
                const fullPath = join(dir, entry.name);
                if (entry.isFile()) {
                    const name = process.platform === "win32"
                        ? entry.name.toLowerCase()
                        : entry.name;
                    if (name === expected) return fullPath;
                    continue;
                }
                if (entry.isDirectory() && depth < MAX_DEPTH) {
                    nextLevel.push(fullPath);
                }
            }
        }
        level = nextLevel;
    }
    return null;
}
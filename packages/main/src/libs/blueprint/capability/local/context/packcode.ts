// packages/main/src/libs/blueprint/capability/local/context/packcode.ts
//
// `{{packcode}}` / `{{packcode "path"}}` helper 的实现。
//
// 语义：
//   - 无参：扫描默认 PAC 目录（<项目根>/meta/pac），按项目根为展示根打包；
//   - 有参：扫描项目根下的指定相对路径目录，同样按项目根为展示根打包。
//
// 路径约定：
//   - 只接受相对项目根的路径；
//   - 统一按 POSIX 分隔符处理（`\` 会先转为 `/`）；
//   - `.` 与 `..` 会被归一化，但 `..` 不允许逃逸项目根；
//   - 不接受操作系统绝对路径或 Windows 驱动器路径。
//
// 打包结果直接复用 `$libs/utils/packcode.ts` 的 `packCodebase`，
// 默认仅匹配 `**/*.md`，与 PAC 源文件形态一致。

import { AgentDirName, MetaDirname } from "$libs/const.js";
import type { IProjectContext } from "$libs/project/type.js";
import { packCodebase } from "$libs/utils/packcode.js";
import Logger from "electron-log/main.js";

/** 默认扫描目录：meta/pac。 */
const DEFAULT_SCAN_SEGMENTS = [MetaDirname, AgentDirName] as const;

function toPosixSegments(p: string): string[] {
    return p
        .replace(/\\/g, "/")
        .split("/")
        .filter((s) => s.length > 0);
}

/**
 * 将相对项目根的路径解析为分段，并阻止 `..` 逃逸项目根。
 */
function resolveProjectSegments(raw: string): string[] {
    const normalized = raw.replace(/\\/g, "/");

    if (normalized.startsWith("/") || /^[a-zA-Z]:\//.test(normalized)) {
        throw new Error(`packcode 只接受相对项目根的路径: ${raw}`);
    }

    const out: string[] = [];
    for (const seg of toPosixSegments(normalized)) {
        if (seg === ".") continue;
        if (seg === "..") {
            if (out.length === 0) {
                throw new Error(`packcode 路径越界，不允许逃逸项目根: ${raw}`);
            }
            out.pop();
            continue;
        }
        out.push(seg);
    }
    return out;
}

function requireProjectPath(
    prj: IProjectContext,
    segments: string[],
    label: string,
): string {
    const abs = prj.getPath(segments);
    if (!abs) {
        throw new Error(`无法解析 ${label}: ${segments.join("/") || "<项目根>"}`);
    }
    return abs;
}

/**
 * 打包指定目录并返回 Repomix 风格 XML 字符串。
 *
 * @param relativePath 相对项目根的扫描路径；省略时扫描默认 PAC 目录（meta/pac）
 * @param prj          项目上下文，用于解析绝对路径
 */
export async function loadPackCode(
    relativePath: string | undefined,
    prj: IProjectContext,
): Promise<string> {
    const trimmed = relativePath?.trim();
    const scanSegments = trimmed
        ? resolveProjectSegments(trimmed)
        : [...DEFAULT_SCAN_SEGMENTS];

    // 展示根始终是项目根，便于 LLM 看到文件在项目中的真实位置。
    const displayRootDir = requireProjectPath(prj, [], "项目根目录");
    const scanRootDir = requireProjectPath(
        prj,
        scanSegments,
        `packcode 扫描目录 (${scanSegments.join("/") || "<项目根>"})`,
    );

    const result = await packCodebase(scanRootDir, displayRootDir);

    Logger.debug(
        `[PAC] packcode 扫描 ${scanRootDir} (displayRoot=${displayRootDir}), ` +
        `files=${result.fileCount}, bytes=${result.totalBytes}`,
    );

    return result.content;
}
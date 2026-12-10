// packages/main/src/libs/blueprint/capability/local/context/packcode.ts
//
// `{{packcode}}` / `{{packcode "path"}}` helper 的实现。
//
// 语义：
//   - 无参：扫描默认 PAC 目录（<项目根>/meta/pac），按项目根为展示根打包；
//   - 有参：扫描项目根下的指定相对路径，同样按项目根为展示根打包。
//
// target-cmd 会话服务存在时：
//   - 若扫描目录命中 <项目根>/meta/pac 前缀，则实际扫描被重定向到
//     <targetPath>/pac/...（命令目录内部**没有** `meta` 段），暴露给 AI 的
//     路径仍然保持原始结构 <projectRoot>/meta/pac/...
//   - 若扫描目录不命中该前缀（例如 <项目根>/src），不做任何重定向。
//
// 路径约定：
//   - 只接受相对项目根的路径；
//   - 统一按 POSIX 分隔符处理（`\` 会先转为 `/`）；
//   - `.` 与 `..` 会被归一化，但 `..` 不允许逃逸项目根；
//   - 不接受操作系统绝对路径或 Windows 驱动器路径；
//   - 相对路径 `meta/pac` 与 `<项目根>/meta/pac` 等价：先由
//     requireProjectPath 换算为绝对路径，再判定是否重定向，口径唯一。
//
// 打包结果直接复用 `$libs/utils/packcode.ts` 的 `packCodebase`，
// 默认仅匹配 `**/*.md`，与 PAC 源文件形态一致。

import {
    getTargetCmdVfs,
    mapEffectiveChildToDisplay,
    redirectPacPath,
    type TargetCmdVfsContext,
} from "$libs/blueprint/services/target-cmd/vfs.js";
import { AgentDirName, MetaDirname } from "$libs/const.js";
import { getRunnerContext } from "$libs/project/controllers/runner.js";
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

function tryGetTargetCmdVfs(prj: IProjectContext): TargetCmdVfsContext | null {
    try {
        const ctx = getRunnerContext();
        if (!ctx || ctx.prj !== prj) return null;
        return getTargetCmdVfs(ctx);
    } catch {
        return null;
    }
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
    const displayScanDir = requireProjectPath(
        prj,
        scanSegments,
        `packcode 扫描目录 (${scanSegments.join("/") || "<项目根>"})`,
    );

    // 命中 <项目根>/meta/pac 前缀才重定向到 <targetPath>/pac/...，其它路径原样。
    // 无参（默认 meta/pac）、显式 "meta/pac" / "meta/pac/sub" 都会命中；
    // 显式 "src" / "meta/pac2" / "<项目根>/src/meta/pac" 不命中。
    //
    // **无 VFS 时**：redirectPacPath 原样返回 displayScanDir，
    // effectiveScanDir === displayScanDir，且不注入 displayPathForFile ——
    // 生成结果与改动前 `packCodebase(displayScanDir, displayRootDir)` 逐字节一致。
    const vfs = tryGetTargetCmdVfs(prj);
    const effectiveScanDir = vfs
        ? redirectPacPath(displayScanDir, vfs)
        : displayScanDir;

    const redirectActive =
        vfs !== null && effectiveScanDir !== displayScanDir;

    const result = await packCodebase(effectiveScanDir, displayRootDir, {
        // 只有真正发生重定向时才注入 displayPathForFile；
        // 未重定向时使用 packCodebase 原生的 displayRootDir 相对规则，
        // 保证与改动前完全等价。
        ...(redirectActive && vfs
            ? {
                displayPathForFile: (absPath: string) =>
                    mapEffectiveChildToDisplay(
                        absPath,
                        effectiveScanDir,
                        displayScanDir,
                        vfs,
                    ),
            }
            : {}),
    });

    Logger.debug(
        `[PAC] packcode 扫描 display=${displayScanDir}, effective=${effectiveScanDir}, ` +
        `displayRoot=${displayRootDir}, files=${result.fileCount}, bytes=${result.totalBytes}`,
    );

    return result.content;
}
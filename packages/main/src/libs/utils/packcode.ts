// packages/main/src/libs/utils/packcode.ts
import fg from "fast-glob";
import { isText } from "istextorbinary";
import type { Stats } from "node:fs";
import { promises as fs } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";

/** 默认打包后缀：仅 .md。 */
const DEFAULT_PATTERNS = ["**/*.md"];

/**
 * 默认忽略目录。这些目录几乎不包含需要提供给模型的源码，且递归扫描成本极高。
 * 想包含其中某些路径的近似做法：缩小 scanRootDir 或传入更精确的 patterns。
 */
const DEFAULT_IGNORE = [
    "**/node_modules/**",
    "**/.git/**",
    "**/dist/**",
    "**/build/**",
    "**/coverage/**",
    "**/.next/**",
    "**/.turbo/**",
    "**/.cache/**",
    "**/.venv/**",
    "**/__pycache__/**",
];

/** 单文件默认体积上限（512 KiB）。超过直接跳过，防止单文件撑爆上下文。 */
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

/** 打包结果累计默认体积上限（1 MiB）。会跳过放不下的文件，并继续尝试后续文件。 */
const DEFAULT_MAX_TOTAL_BYTES = 1 * 1024 * 1024;

/** 二进制快速探针只扫前 8 KiB，足以覆盖文本/二进制的判断。 */
const BINARY_PROBE_BYTES = 8192;

export interface PackCodebaseOptions {
    /** 相对 scanRootDir 的 glob 列表，默认仅匹配 *.md。 */
    patterns?: string[];
    /** 在默认忽略基线之上额外忽略的 glob；不读取 .gitignore。 */
    ignore?: string[];
    /** 附加在 <file_summary> 头部的自定义指令。 */
    instructions?: string;
    /** 单文件字节上限；超过此值的文件被跳过。默认 512 KiB。 */
    maxFileBytes?: number;
    /** 累计打包字节上限；会跳过超出上限的文件，并继续尝试后续可放入的文件。默认 1 MiB。 */
    maxTotalBytes?: number;
    /** 是否包含点开头的隐藏文件/目录（node_modules、.git 仍在默认忽略内）。默认 false。 */
    dot?: boolean;
    /**
     * 自定义展示绝对路径解析器。
     *
     * 入参：
     * - absolutePath：实际扫描到的绝对路径；
     * - scanRelativePath：相对 scanRootDir 的路径（fast-glob 返回）。
     *
     * 返回：
     * - 用于计算“展示路径”的绝对路径；packCodebase 会再计算它相对 displayRootDir 的路径。
     *
     * 典型用途：target-cmd VFS 下，实际扫描命令目录，但展示为项目侧 `meta/pac/...`。
     */
    displayPathForFile?: (absolutePath: string, scanRelativePath: string) => string;
}

export interface PackCodebaseFileEntry {
    /** 相对 displayRootDir 的路径（posix 分隔符）。 */
    path: string;
    bytes: number;
    /** 非空表示该文件未打入 <files>（超限/非文本/读取失败等）。 */
    skippedReason?: string;
}

export interface PackCodebaseResult {
    /** 实际扫描的绝对路径。 */
    scanRootDir: string;
    /** 生成输出文件路径时使用的绝对路径（调用方视角下的"项目根目录"）。 */
    displayRootDir: string;
    /** 所有匹配到的文件的清单，含被跳过项；path 相对 displayRootDir。 */
    files: PackCodebaseFileEntry[];
    /** 成功打包的文件数（不含 skipped）。 */
    fileCount: number;
    /** 成功打包的文件字节总和。 */
    totalBytes: number;
    /** 与 Repomix 风格对齐的 XML 字符串，可直接注入模型上下文。 */
    content: string;
}

/**
 * 扫描 scanRootDir 下匹配 patterns 的文件，按 displayRootDir 计算展示路径，
 * 打包为 Repomix 风格 XML 字符串。
 *
 * displayRootDir 只影响输出路径，不影响扫描范围。扫描子目录但希望文件路径
 * 相对于项目根展示时，可传入项目根作为 displayRootDir。
 *
 * 设计要点：
 * - 通过 stat + 0x00 探针 + istextorbinary 三重判定过滤二进制文件，
 *   isText 返回 null 时按文本处理，避免误杀正常源码。
 * - 单文件大小超限时**跳过整个文件**，而不是截断内容（截断源码会误导模型）。
 * - 累计超出 maxTotalBytes 时跳过当前文件，并继续尝试后续可放入的文件；
 *   由上层（tool 的 toModelOutput）生成 warning，而不是抛错。
 * - `<directory_structure>` 反映的是**匹配到的全部文件**，
 *   而 `<files>` 只包含成功打包的文件——这样模型能从缺口识别"文件存在但被跳过"。
 *
 * 已知限制（与 Repomix 一致）：若某文件内容本身包含 `</file>` 字面量，
 * 会破坏 <files> 的 XML 结构；不转义内容是为了不混淆源码本身。
 */
export async function packCodebase(
    scanRootDir: string,
    displayRootDir: string = scanRootDir,
    options: PackCodebaseOptions = {},
): Promise<PackCodebaseResult> {
    const resolvedScanRootDir = resolve(scanRootDir);
    const resolvedDisplayRootDir = resolve(displayRootDir);

    const {
        patterns = DEFAULT_PATTERNS,
        ignore = [],
        instructions = "该打包结果是若干文件的合并表示形式，用于 AI 上下文分析。",
        maxFileBytes = DEFAULT_MAX_FILE_BYTES,
        maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
        dot = false,
        displayPathForFile,
    } = options;

    const normalizedPatterns = patterns.length > 0 ? patterns : DEFAULT_PATTERNS;

    const scanRelativePaths = await fg(normalizedPatterns, {
        cwd: resolvedScanRootDir,
        ignore: [...DEFAULT_IGNORE, ...ignore],
        onlyFiles: true,
        dot,
        unique: true,
        absolute: false,
        suppressErrors: true,
    });

    scanRelativePaths.sort();

    if (scanRelativePaths.length === 0) {
        return {
            scanRootDir: resolvedScanRootDir,
            displayRootDir: resolvedDisplayRootDir,
            files: [],
            fileCount: 0,
            totalBytes: 0,
            content:
                `<!-- 在 ${resolvedScanRootDir} 下未匹配到任何文件 ` +
                `(patterns: ${normalizedPatterns.join(", ")}; ` +
                `displayRoot: ${resolvedDisplayRootDir}) -->`,
        };
    }

    const files: PackCodebaseFileEntry[] = [];
    const fileBlocks: string[] = [];
    const displayPaths: string[] = [];
    let totalBytes = 0;

    for (const scanRelativePath of scanRelativePaths) {
        const absPath = join(resolvedScanRootDir, scanRelativePath);

        const displayAbsPath =
            displayPathForFile?.(absPath, scanRelativePath) ?? absPath;

        const relToDisplay = relativeToOrSelf(
            resolvedDisplayRootDir,
            displayAbsPath,
            scanRelativePath,
        );
        displayPaths.push(relToDisplay);

        let stat: Stats;
        try {
            stat = await fs.stat(absPath);
        } catch (err) {
            files.push({
                path: relToDisplay,
                bytes: 0,
                skippedReason: `stat 失败: ${(err as Error).message}`,
            });
            continue;
        }

        if (!stat.isFile()) {
            // 符号链接目标变成目录等；不入账。
            continue;
        }

        if (stat.size > maxFileBytes) {
            files.push({
                path: relToDisplay,
                bytes: stat.size,
                skippedReason: `大小 ${formatBytes(stat.size)} 超过单文件上限 ${formatBytes(maxFileBytes)}`,
            });
            continue;
        }

        if (totalBytes + stat.size > maxTotalBytes) {
            files.push({
                path: relToDisplay,
                bytes: stat.size,
                skippedReason: `累计大小即将超过总上限 ${formatBytes(maxTotalBytes)}`,
            });
            continue;
        }

        let buffer: Buffer;
        try {
            buffer = await fs.readFile(absPath);
        } catch (err) {
            files.push({
                path: relToDisplay,
                bytes: 0,
                skippedReason: `读取失败: ${(err as Error).message}`,
            });
            continue;
        }

        const probe = buffer.subarray(0, BINARY_PROBE_BYTES);
        if (probe.includes(0)) {
            files.push({
                path: relToDisplay,
                bytes: stat.size,
                skippedReason: "二进制文件（含 0x00）",
            });
            continue;
        }

        if (isText(basename(absPath), buffer) === false) {
            files.push({
                path: relToDisplay,
                bytes: stat.size,
                skippedReason: "istextorbinary 判定为二进制",
            });
            continue;
        }

        const content = buffer.toString("utf-8");
        totalBytes += stat.size;
        files.push({ path: relToDisplay, bytes: stat.size });
        fileBlocks.push(
            `  <file path="${escapeXml(relToDisplay)}">\n${content}\n  </file>`,
        );
    }

    const tree = buildTree(displayPaths);

    const summary = [
        "<file_summary>",
        `  <generation_header>${escapeXml(instructions)}</generation_header>`,
        "  <purpose>将多个文件合并为单一文档，供 AI 阅读、分析和修改。</purpose>",
        "  <file_format>",
        `    每个文件由 <file path="..."> 标签包裹，path 属性是该文件相对于项目根目录的路径。`,
        "    文件内容直接位于标签内部，保持原始格式。",
        "  </file_format>",
        "  <usage_guidelines>",
        "    - 此文件应视为只读快照，原始文件位于文件系统中。",
        `    - 当需要修改或引用某个文件时，请使用 <file path="..."> 中的路径精确指代。`,
        "    - 目录结构在 <directory_structure> 中给出，可用于理解文件间关系。",
        "  </usage_guidelines>",
        "</file_summary>",
    ].join("\n");

    const directoryStructure = [
        "<directory_structure>",
        tree,
        "</directory_structure>",
    ].join("\n");

    const filesSection = [
        "<files>",
        fileBlocks.join("\n\n"),
        "</files>",
    ].join("\n");

    return {
        scanRootDir: resolvedScanRootDir,
        displayRootDir: resolvedDisplayRootDir,
        files,
        fileCount: files.filter((f) => !f.skippedReason).length,
        totalBytes,
        content: [summary, directoryStructure, filesSection].join("\n\n"),
    };
}

/**
 * 计算 target 相对 base 的 POSIX 路径；当两者为同一目录（相对路径为空）或
 * 目标不在 base 之下时，回退到 scanRelativePath。
 */
function relativeToOrSelf(
    base: string,
    target: string,
    fallback: string,
): string {
    const rel = relative(base, target);
    if (!rel) return toPosixPath(fallback);
    if (rel === ".") return toPosixPath(fallback);
    return toPosixPath(rel);
}

/** 树节点用嵌套 Map 表示，避免 null/Object 混用导致的边界情况。 */
interface TreeNode {
    children: Map<string, TreeNode>;
}

function buildTree(paths: string[]): string {
    const root: TreeNode = { children: new Map() };

    for (const p of paths) {
        const parts = p.split("/").filter(Boolean);
        if (parts.length === 0) continue;
        let node = root;
        for (const part of parts) {
            let child = node.children.get(part);
            if (!child) {
                child = { children: new Map() };
                node.children.set(part, child);
            }
            node = child;
        }
    }

    return renderTree(root, 0);
}

function renderTree(node: TreeNode, depth: number): string {
    const lines: string[] = [];
    const entries = [...node.children.entries()].sort(([a], [b]) =>
        a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }),
    );

    entries.forEach(([name, child], idx) => {
        const isLast = idx === entries.length - 1;
        const prefix = "  ".repeat(depth);
        const connector = isLast ? "└── " : "├── ";
        const isDir = child.children.size > 0;
        lines.push(
            `${prefix}${connector}${escapeXml(name)}${isDir ? "/" : ""}`,
        );
        if (isDir) {
            lines.push(renderTree(child, depth + 1));
        }
    });

    return lines.filter(Boolean).join("\n");
}

function toPosixPath(path: string): string {
    return path.split(sep).join("/");
}

const XML_ESCAPES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&apos;",
};

function escapeXml(str: string): string {
    return str.replace(/[&<>"']/g, (c) => XML_ESCAPES[c]!);
}

export function formatBytes(bytes: number): string {
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
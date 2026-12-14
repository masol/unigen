// packages/main/src/libs/mcp/catalog/loader.ts
//
// catalog 数据由 data 目录下的 JSON 文件驱动：
//   - <resources>/data/mcp-catalog/*.json  —— 发行包内置（只读）
//   - <userData>/data/mcp-catalog/*.json   —— 用户覆盖 / 自定义（可写）
//
// 合并语义：两个目录全部扫描，同一 id 时 userData 覆盖 resources。
// 每个文件对应一个 CatalogEntry；文件名不参与 id 解析（id 取文件内字段）。
//
// 该模块只负责"扫描 + 解析 + 校验 + **平台过滤**"，不做持久化；
// 写入 LanceDB 与增量 diff 由 `./store.js` 负责。
//
// 【平台过滤】
//   条目的 `platforms` 字段缺失 / 空数组 → 视为"不限平台"；
//   非空 → 严格白名单，只有 `process.platform` 在列表中才保留。
//
//   过滤点**只在本文件**：
//     - 通过过滤的条目继续流入 store.ts（写入 searchsrv）；
//     - 未通过过滤的条目被 warn 并跳过；
//     - 因此 store.ts / ensure.ts 都**不感知** platforms 字段，
//       也不需要各自的过滤逻辑；
//     - 从"曾经支持的平台"换到"当前不支持的平台"时，store.ts
//       的增量 diff 会自然把该条目从 LanceDB 中删除。

import { dataCenter } from "$libs/utils/sys/data.js";
import Logger from "electron-log/main.js";
import fg from "fast-glob";
import { pathExists } from "fs-extra";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { CatalogEntry } from "./types.js";

/** 目录名；相对 data 根。 */
export const MCP_CATALOG_DIR_NAME = "mcp_catalog";

/**
 * `NodeJS.Platform` 的枚举值。
 *
 * Zod 侧需要显式列出（`z.enum` 要求字面量数组），无法直接引用
 * `NodeJS.Platform` 类型。这里用 `satisfies` 保证与 TS 类型对齐：
 *   - 若未来 Node.js 增加新平台而本列表未同步，`satisfies` 会报错
 *     （缺项），提醒维护者补齐；
 *   - 若列表里出现了 Node.js 类型中不存在的值（拼写错误），
 *     `satisfies` 也会报错。
 *
 * 这一层防护**纯类型**，运行时无成本。
 */
const NODE_PLATFORMS = [
    "aix",
    "android",
    "darwin",
    "freebsd",
    "haiku",
    "linux",
    "openbsd",
    "sunos",
    "win32",
    "cygwin",
    "netbsd",
] as const satisfies readonly NodeJS.Platform[];

const PlatformsSchema = z
    .array(z.enum(NODE_PLATFORMS))
    .optional();

const ApiKeyAuthSchema = z.object({
    kind: z.literal("apiKey"),
    headerName: z.string().trim().min(1),
    headerPrefix: z.string().optional(),
    // 兼容 Zod v3 / v4：`z.string().url()` 两边都能用。
    acquireUrl: z.string().url(),
    description: z.string(),
    placeholder: z.string().optional(),
});

const OAuthAuthSchema = z.object({
    kind: z.literal("oauth"),
    acquireUrl: z.string().url(),
    description: z.string(),
});

const WebServerSchema = z.object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    description: z.string().optional(),
    kind: z.literal("web"),
    platforms: PlatformsSchema,
    transport: z.object({
        type: z.enum(["http", "sse"]),
        url: z.string().url(),
        headers: z.record(z.string(), z.string()).optional(),
    }),
    auth: z
        .union([ApiKeyAuthSchema, OAuthAuthSchema])
        .optional(),
});

const LocalInstallSchema = z.union([
    z.object({
        via: z.literal("package"),
        packageId: z.string().trim().min(1),
    }),
    z.object({
        via: z.literal("toolspec"),
        toolspecId: z.string().trim().min(1),
    }),
    // 内联 manager：四要素全部必填，因为这是**唯一**来源（无外部 spec）。
    z.object({
        via: z.literal("manager"),
        manager: z.enum(["uv", "npm"]),
        package: z.string().trim().min(1),
        // executable 限制为安全文件名；不允许含 `/` / `\` / `..` 等。
        executable: z
            .string()
            .trim()
            .min(1)
            .regex(
                /^[A-Za-z0-9._+-]+$/,
                "executable 必须是安全文件名（字母 / 数字 / 点 / 下划线 / 加 / 减）",
            ),
    }),
]);

const LocalServerSchema = z.object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    description: z.string().optional(),
    kind: z.literal("local"),
    platforms: PlatformsSchema,
    install: LocalInstallSchema,
    argvTemplate: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
});

const CatalogEntrySchema = z.discriminatedUnion("kind", [
    WebServerSchema,
    LocalServerSchema,
]);

/**
 * 平台过滤：`platforms` 缺失 / 空数组 → 保留；非空且含当前平台 → 保留。
 *
 * 语义刻意"空数组 = 不限"：
 *   - 用户手写 `platforms: []` 时，若解释成"不支持任何平台"会把条目
 *     静默过滤掉，且日志里看不出原因（用户会以为 JSON 坏了）；
 *   - 解释成"不限"是**更宽容**的选择，且与"缺失"一致（JSON 里删字段
 *     等价于写 `[]`），用户不会因笔误踩坑。
 */
function isPlatformSupported(entry: CatalogEntry): boolean {
    const list = entry.platforms;
    if (!list || list.length === 0) return true;
    return list.includes(process.platform);
}

/**
 * 从 data 中心（resources + userData）扫描 catalog 文件。
 *
 * 不缓存结果：调用方（store.ts）负责在同步时使用；
 * `ensure` 在 searchdb 未就绪时也会复用本函数做兜底查询。
 */
export async function loadCatalogEntriesFromDataCenter(): Promise<
    CatalogEntry[]
> {
    return loadCatalogEntriesFromDirs([
        dataCenter.pathInRes(MCP_CATALOG_DIR_NAME),
        dataCenter.pathInData(MCP_CATALOG_DIR_NAME),
    ]);
}

/**
 * 扫描给定目录列表中的 `*.json` 文件。
 *
 * - 每个文件必须是一个 CatalogEntry 对象；
 * - 文件内的 `id` 是唯一键；同 id 时后者覆盖前者（目录顺序决定优先级）；
 * - 解析 / 校验失败时只告警并跳过，不影响其它条目；
 * - **平台不匹配**的条目也会被跳过（见 `isPlatformSupported`）。
 *
 * 关于过滤的**顺序**：
 *   1. JSON 解析失败 → warn + skip；
 *   2. Zod 校验失败 → warn + skip；
 *   3. 平台不匹配     → debug 日志 + skip；
 *   4. 通过           → 进入 merged。
 *
 * 第 3 步用 **debug** 而非 warn —— 因为它**不是**"用户的错误"：
 *   - 用户下载了包含全部平台的 catalog 发行包，非本平台条目被跳过
 *     是**预期行为**；
 *   - 若用 warn，启动日志会被大量"跳过 xxx（darwin not in [win32]）"
 *     淹没（一次启动可能十几条）；
 *   - 但 debug 仍能让"我明明写了 catalog 却看不到"的场景可以追查。
 */
export async function loadCatalogEntriesFromDirs(
    dirs: readonly string[],
): Promise<CatalogEntry[]> {
    const merged = new Map<string, CatalogEntry>();

    for (const dir of dirs) {
        if (!(await pathExists(dir))) continue;

        let files: string[];
        try {
            files = await fg("*.json", {
                cwd: dir,
                onlyFiles: true,
                absolute: false,
                dot: false,
            });
        } catch (error) {
            Logger.warn(
                `[MCP][catalog] 扫描目录失败，已跳过: ${dir}`,
                error,
            );
            continue;
        }

        for (const rel of files.sort()) {
            const full = join(dir, rel);

            let raw: string;
            try {
                raw = await readFile(full, "utf8");
            } catch (error) {
                Logger.warn(
                    `[MCP][catalog] 读取文件失败，已跳过: ${full}`,
                    error,
                );
                continue;
            }

            let parsed: unknown;
            try {
                parsed = JSON.parse(raw);
            } catch (error) {
                Logger.warn(
                    `[MCP][catalog] JSON 解析失败，已跳过: ${full}`,
                    error,
                );
                continue;
            }

            const result = CatalogEntrySchema.safeParse(parsed);
            if (!result.success) {
                Logger.warn(
                    `[MCP][catalog] 条目校验失败，已跳过: ${full}`,
                    result.error,
                );
                continue;
            }

            const entry = result.data as CatalogEntry;

            // ── 平台过滤 ──
            // 放在"解析 + 校验成功"之后：
            //   - JSON 坏了 → 前面已经 warn（用户确实需要修）；
            //   - 平台不匹配 → 是正常的（用户不该被噪音打扰），debug 即可。
            if (!isPlatformSupported(entry)) {
                Logger.debug(
                    `[MCP][catalog] 跳过不支持的平台条目: ${entry.id} ` +
                    `(platform=${process.platform}, ` +
                    `supported=${JSON.stringify(entry.platforms)}) — ${full}`,
                );
                continue;
            }

            if (merged.has(entry.id)) {
                Logger.warn(
                    `[MCP][catalog] 重复的 catalog id，后写覆盖: ${entry.id} (${full})`,
                );
            }
            merged.set(entry.id, entry);
        }
    }

    return [...merged.values()];
}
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

export const MCP_CATALOG_DIR_NAME = "mcp_catalog";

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

/**
 * 可执行文件名（只允许安全字符；不允许 `/`、`\`、`..`）。
 *
 * 与 `packages/types.ts` 中的 `assertPackageSpec` 用同一套正则
 * （`[A-Za-z0-9._+-]+`）；两处显式独立声明，而不是从一个常量 import ——
 * 因为 catalog 与 packages 是**两个层**，不应互相耦合。
 */
const EXECUTABLE_PATTERN = /^[A-Za-z0-9._+-]+$/;

const ExecutableNameSchema = z
    .string()
    .trim()
    .min(1)
    .regex(
        EXECUTABLE_PATTERN,
        "executable 必须是安全文件名（字母 / 数字 / 点 / 下划线 / 加 / 减）",
    );

const ExecutableMapSchema = z
    .record(z.enum(NODE_PLATFORMS), ExecutableNameSchema)
    .optional();

const LocalInstallSchema = z.union([
    z.object({
        via: z.literal("package"),
        packageId: z.string().trim().min(1),
    }),
    z.object({
        via: z.literal("toolspec"),
        toolspecId: z.string().trim().min(1),
    }),
    z
        .object({
            via: z.literal("manager"),
            manager: z.enum(["uv", "npm"]),
            package: z.string().trim().min(1),
            executable: ExecutableNameSchema,
            executableMap: ExecutableMapSchema,
        })
        .superRefine((value, ctx) => {
            // 交叉校验：executableMap 里声明的每个平台，值必须是安全文件名
            // （已由 ExecutableNameSchema 保证）；此处只验证 key 合法性。
            // 目前 Zod 的 record(enum, schema) 已保证 key 在枚举内，无需重复。

            // 冗余防线：即便 schema 里已经声明了 min(1) / regex，
            // 也用纯函数再确认一次 `executable` 非空（防止 Zod 版本差异）。
            if (!value.executableMap || Object.keys(value.executableMap).length === 0) {
                if (!value.executable?.trim()) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        path: ["executable"],
                        message: "via=manager 时必须提供 executable 或 executableMap",
                    });
                }
            }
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

function isPlatformSupported(entry: CatalogEntry): boolean {
    const list = entry.platforms;
    if (!list || list.length === 0) return true;
    return list.includes(process.platform);
}

export async function loadCatalogEntriesFromDataCenter(): Promise<
    CatalogEntry[]
> {
    return loadCatalogEntriesFromDirs([
        dataCenter.pathInRes(MCP_CATALOG_DIR_NAME),
        dataCenter.pathInData(MCP_CATALOG_DIR_NAME),
    ]);
}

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
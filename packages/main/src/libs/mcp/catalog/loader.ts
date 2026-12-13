// packages/main/src/libs/mcp/catalog/loader.ts
//
// catalog 数据由 data 目录下的 JSON 文件驱动：
//   - <resources>/data/mcp-catalog/*.json  —— 发行包内置（只读）
//   - <userData>/data/mcp-catalog/*.json   —— 用户覆盖 / 自定义（可写）
//
// 合并语义：两个目录全部扫描，同一 id 时 userData 覆盖 resources。
// 每个文件对应一个 CatalogEntry；文件名不参与 id 解析（id 取文件内字段）。
//
// 该模块只负责“扫描 + 解析 + 校验”，不做持久化；
// 写入 LanceDB 与增量 diff 由 `./store.js` 负责。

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
    transport: z.object({
        type: z.enum(["http", "sse"]),
        url: z.string().url(),
        headers: z.record(z.string(), z.string()).optional(),
    }),
    auth: z
        .union([ApiKeyAuthSchema, OAuthAuthSchema])
        .optional(),
});

const LocalServerSchema = z.object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    description: z.string().optional(),
    kind: z.literal("local"),
    install: z.union([
        z.object({
            via: z.literal("package"),
            packageId: z.string().trim().min(1),
        }),
        z.object({
            via: z.literal("toolspec"),
            toolspecId: z.string().trim().min(1),
        }),
    ]),
    argvTemplate: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
});

const CatalogEntrySchema = z.discriminatedUnion("kind", [
    WebServerSchema,
    LocalServerSchema,
]);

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
 * - 解析 / 校验失败时只告警并跳过，不影响其它条目。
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
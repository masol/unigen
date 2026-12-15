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
//
// ── 本次改动（按"对非必要字段容错"原则）─────────────────────
//
//   1. **修正 Zod v4 的 record 语义陷阱**：
//      `z.record(z.enum(NODE_PLATFORMS), X)` 在 v4 下表示"**所有**
//      NODE_PLATFORMS 的 key 都必须出现" —— 这会导致只写
//      `executableMap: { win32: "..." }` 的合法 JSON 被判为非法
//      （没有任何用户会写 11 个平台的完整映射表）。
//
//      v3 → v4 的迁移会静默破坏原有 JSON，必须修正：
//        - 改用 `z.record(z.string(), X)` + 手写平台合法性校验
//          （越过 Zod 的语义差异，行为在 v3/v4 一致）；
//        - 只对出现的 key 做平台合法性检查，不强制全集。
//
//   2. **非必要字段容错**：
//      `name` / `description` / `platforms` / `argvTemplate` / `env` /
//      `cwd` / `auth` 全部改为"缺失 → 合理默认值"，不再因为某一项
//      缺失就丢弃整条 entry。
//      catalog 的核心是"id + kind + install/transport"；其它字段都有
//      回落值（`name` ← `id`，`description` ← ""，`platforms` ← 全平台）。
//
//   3. **仍在 schema 层拦截"真正致命"的缺失**：
//      - `id` 缺失 / 空串；
//      - `kind` 不是 "web" / "local"；
//      - `local` 下 `install` 缺失；
//      - `web` 下 `transport` 缺失或 `type` 不在枚举内；
//      - `via: "manager"` 且 `executable` 与 `executableMap` 都为空。
//      其它都放宽。

import { dataCenter } from "$libs/utils/sys/data.js";
import Logger from "electron-log/main.js";
import fg from "fast-glob";
import { pathExists } from "fs-extra";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { CatalogEntry } from "./types.js";

export const MCP_CATALOG_DIR_NAME = "mcp_catalog";

/** 全部 Node.js 官方平台（用于 `executableMap` 的 key 合法性检查）。 */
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

const NODE_PLATFORM_SET = new Set<string>(NODE_PLATFORMS);

/**
 * 平台白名单：缺失 / 空数组 / 出现未知平台 → **过滤掉未知项**；
 * 全部未知 / 空 → 返回 undefined（= "不限平台"）。
 *
 * 为什么不直接用 `z.array(z.enum(NODE_PLATFORMS))`：
 *   - JSON 里写错一个平台名（比如 "linux " 带空格 / "macos" 旧名）
 *     会导致**整条 entry 被丢弃**，代价太大；
 *   - 更宽容的做法：把未知平台过滤掉，同时通过 superRefine 加 warn。
 *     这样 "macos" → 被忽略、"linux" → 保留，entry 依然可用。
 */
const PlatformsSchema = z
    .array(z.string())
    .optional()
    .transform((value) => {
        if (!value) return undefined;
        const valid = value.filter((p): p is NodeJS.Platform =>
            NODE_PLATFORM_SET.has(p),
        );
        if (valid.length !== value.length) {
            const dropped = value.filter((p) => !NODE_PLATFORM_SET.has(p));
            Logger.warn(
                `[MCP][catalog] platforms 中存在未知平台名，已忽略: ` +
                `[${dropped.join(", ")}]（保留 ${JSON.stringify(valid)}）`,
            );
        }
        return valid.length === 0 ? undefined : valid;
    });

const ApiKeyAuthSchema = z.object({
    kind: z.literal("apiKey"),
    headerName: z.string().trim().min(1),
    headerPrefix: z.string().optional(),
    acquireUrl: z.string().url(),
    /** 缺失 → 空串；非必要信息。 */
    description: z.string().optional().default(""),
    placeholder: z.string().optional(),
});

const OAuthAuthSchema = z.object({
    kind: z.literal("oauth"),
    acquireUrl: z.string().url(),
    description: z.string().optional().default(""),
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

/**
 * `executableMap` 的 schema。
 *
 * **关键修正**：用 `z.record(z.string(), X)` 而非
 * `z.record(z.enum(NODE_PLATFORMS), X)`：
 *   - 前者允许"只写部分平台"（这正是 `executableMap` 的用法）；
 *   - 后者在 Zod v4 下要求"全部 key 都出现"，会误判合法 JSON。
 *
 * 平台名的合法性由 `superRefine` 单独检查：
 *   - 遇到未知平台名 → **不报错**，改为 warn 并丢弃该 key；
 *     （丢 key 是保守行为，因为对应平台上的入口会回退到 `executable`）
 *   - 这样非致命错误不会让整条 entry 被丢弃。
 *
 * 值类型仍要求"安全文件名"——这是安全边界，必须保留。
 */
const ExecutableMapSchema = z
    .record(z.string(), ExecutableNameSchema)
    .optional()
    .transform((value) => {
        if (!value) return undefined;
        const out: Partial<Record<NodeJS.Platform, string>> = {};
        const unknown: string[] = [];
        for (const [k, v] of Object.entries(value)) {
            if (NODE_PLATFORM_SET.has(k)) {
                out[k as NodeJS.Platform] = v;
            } else {
                unknown.push(k);
            }
        }
        if (unknown.length > 0) {
            Logger.warn(
                `[MCP][catalog] executableMap 中存在未知平台名，已忽略: ` +
                `[${unknown.join(", ")}]`,
            );
        }
        return Object.keys(out).length === 0 ? undefined : out;
    });

/**
 * 三种 install 变体。
 *
 * - `via: "package"`  → 引用外部 PackageSpec id；
 * - `via: "toolspec"` → 引用 coderuntime toolspec id；
 * - `via: "manager"`  → 内联 uv / npm 安装信息。
 *
 * `via: "manager"` 要求 `executable` / `executableMap` **至少一个**给出，
 * 否则安装后必然找不到入口。其它字段（description / argvTemplate 等）
 * 由外层 `LocalServerSchema` 处理，缺失有默认值。
 */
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
            executable: ExecutableNameSchema.optional(),
            executableMap: ExecutableMapSchema,
        })
        .superRefine((value, ctx) => {
            // 交叉校验：`executable` 与 `executableMap` 至少要有一个。
            // 否则安装后必然找不到入口 —— 这是配置错误，必须拦截。
            const hasExecutable = !!value.executable?.trim();
            const hasMap =
                !!value.executableMap &&
                Object.keys(value.executableMap).length > 0;
            if (!hasExecutable && !hasMap) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["executable"],
                    message:
                        "via=manager 时必须提供 executable 或 executableMap 至少一个",
                });
            }
        })
        // 交叉校验通过后，补齐 `executable`（用 executableMap 里的当前平台 / 任意一个值）。
        // 这是为了让下游（ensure.ts）不必重复处理 "executable 缺失" 的分支。
        .transform((value) => {
            if (value.executable?.trim()) return value;
            const map = value.executableMap;
            if (!map) return value;
            const platformExecutable =
                map[process.platform] ?? Object.values(map)[0];
            if (!platformExecutable) return value;
            return { ...value, executable: platformExecutable };
        }),
]);

/**
 * web 传输字段的 schema。
 *
 * `type` 严格限 enum（不可推断）；
 * `url` 非空字符串（url() 校验太严，允许相对 / 模板 placeholder 如 `${HOST}`）；
 * `headers` 允许部分自定义 key。
 */
const WebTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
});

const WebServerSchema = z.object({
    id: z.string().trim().min(1),
    /** 缺失 → 回退到 id（在顶层 transform 里统一处理）。 */
    name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    kind: z.literal("web"),
    platforms: PlatformsSchema,
    transport: WebTransportSchema,
    auth: z
        .union([ApiKeyAuthSchema, OAuthAuthSchema])
        .optional(),
});

const LocalServerSchema = z.object({
    id: z.string().trim().min(1),
    /** 缺失 → 回退到 id。 */
    name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    kind: z.literal("local"),
    platforms: PlatformsSchema,
    install: LocalInstallSchema,
    /** 缺失 → undefined（ensure.ts 用 `?? []` 处理）。 */
    argvTemplate: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
});

/**
 * catalog entry 顶层 schema。
 *
 * 最后一段 `.transform` 负责：
 *   1. `name` 缺失 → 回退到 `id`（让下游不必处处 `?? id`）；
 *   2. `description` 缺失 → 回退到 `""`；
 *   3. 保证 `platforms` 要么是 undefined，要么非空数组。
 *
 * 这些是"语义默认值"，不影响"是否可用"的判定。
 */
const CatalogEntrySchema = z
    .discriminatedUnion("kind", [WebServerSchema, LocalServerSchema])
    .transform((entry): CatalogEntry => {
        const name = entry.name && entry.name.trim() ? entry.name : entry.id;
        const description = entry.description ?? "";
        return {
            ...entry,
            name,
            description,
        } as CatalogEntry;
    });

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

    // 诊断计数据（上一轮已加，保留）。
    let filesSeen = 0;
    let filesRead = 0;
    let jsonParsed = 0;
    let schemaPassed = 0;
    let platformFiltered = 0;

    for (const dir of dirs) {
        if (!(await pathExists(dir))) {
            Logger.debug(`[MCP][catalog][loader] 目录不存在，跳过: ${dir}`);
            continue;
        }
        Logger.debug(`[MCP][catalog][loader] 开始扫描目录: ${dir}`);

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

        // Logger.debug(
        //     `[MCP][catalog][loader] 目录 ${dir} 下匹配 *.json 文件 ${files.length} 个: ` +
        //     `[${files.join(", ")}]`,
        // );

        for (const rel of files.sort()) {
            const full = join(dir, rel);
            filesSeen += 1;

            let raw: string;
            try {
                raw = await readFile(full, "utf8");
                filesRead += 1;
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
                jsonParsed += 1;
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
            schemaPassed += 1;

            const entry = result.data;

            if (!isPlatformSupported(entry)) {
                platformFiltered += 1;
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
            // Logger.debug(
            //     `[MCP][catalog][loader] 载入条目 id="${entry.id}" kind="${entry.kind}" ` +
            //     `from ${full}`,
            // );
        }
    }

    const finalIds = [...merged.keys()];
    Logger.debug(
        `[MCP][catalog][loader] 加载汇总: ` +
        `filesSeen=${filesSeen}, filesRead=${filesRead}, jsonParsed=${jsonParsed}, ` +
        `schemaPassed=${schemaPassed}, platformFiltered=${platformFiltered}, ` +
        `final=${finalIds.length}, ids=[${finalIds.join(", ")}]`,
    );

    return [...merged.values()];
}
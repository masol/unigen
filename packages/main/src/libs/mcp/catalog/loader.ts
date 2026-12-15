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
// 【平台过滤】（略，见原注释）
//
// ── 本次改动（local + http/sse 支持）───────────────────────
//
//   在 `LocalServerSchema` 中新增可选 `transport`（含 `auth`），
//   与 `CatalogLocalHttpTransport` 类型一一对应：
//     - `type` 严格 enum（"http" / "sse"）；
//     - `url` 允许非绝对形式（占位符 / 相对路径，避免 `url()` 误判）；
//     - `headers` / `auth` 与 web 共用同一套 schema；
//     - 缺省时不产出 `transport` 字段（= stdio，旧行为不变）。
//
//   向后兼容：
//     - 旧 catalog JSON 所有字段都是"存在即校验"，不写 `transport`
//       不会触发任何新校验；
//     - 校验完整体的 `.transform()` 只补 `name` / `description`
//       默认值，`transport` 原样透传。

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
 * 平台白名单（略，见原注释）。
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
 * 鉴权 schema（web / local-http 共用）。
 *
 * 提取为常量：两个分支（web、local.transport）使用完全相同的结构，
 * 避免两处 schema 漂移。
 */
const AuthSchema = z.union([ApiKeyAuthSchema, OAuthAuthSchema]);

/**
 * 可执行文件名（只允许安全字符；不允许 `/`、`\`、`..`）。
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
 * `executableMap` 的 schema（略，见原注释）。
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
 * 三种 install 变体（略，见原注释）。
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
 * web 传输字段的 schema（略，见原注释）。
 */
const WebTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
});

const WebServerSchema = z.object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    kind: z.literal("web"),
    platforms: PlatformsSchema,
    transport: WebTransportSchema,
    auth: AuthSchema.optional(),
});

/**
 * ✨ local 的"前置进程 + http/sse"连接 schema。
 *
 * 与 `WebTransportSchema` 的差异：
 *   - 多了 `auth`（web 是顶层 `auth`，local 是 transport.auth，
 *     避免与外部 `install` 语义混淆）；
 *   - `url` 允许非绝对形式（占位符 / 相对路径）；
 *   - `headers` 语义相同。
 *
 * 校验策略：
 *   - 缺省 `type` → 无效（必须显式指定）；
 *   - 允许 `type` 之外的字段为 undefined（`headers` / `auth` 可选）。
 */
const LocalHttpTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
    auth: AuthSchema.optional(),
});

const LocalServerSchema = z.object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
    kind: z.literal("local"),
    platforms: PlatformsSchema,
    install: LocalInstallSchema,
    argvTemplate: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    /**
     * ✨ 非 stdio 连接声明。缺省 = stdio（旧行为）。
     *
     * 之所以命名 `transport`（而不是 `httpTransport`）：
     *   - 与 `CatalogWebServer.transport` 命名一致；
     *   - 从字段内容（`type: "http"|"sse"`）即可读；
     *   - 未来若扩展 `type: "websocket"` 等，不需要改字段名。
     */
    transport: LocalHttpTransportSchema.optional(),
});

/**
 * catalog entry 顶层 schema（略，见原注释）。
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
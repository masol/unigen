// packages/main/src/libs/mcp/catalog/loader.ts
//
// （头部注释同上一版；本次新增：install / url 可选，oauth issuer，
//  OAuth clientId / scopes / resource / authorizationParams，交叉校验）
//
// ── 本次改动 ────────────────────────────────────────────────
//
//   1. `LocalServerSchema.install` 改为 `.optional()`；
//      但**追加** `.superRefine()`：当 `install` 缺失时，必须存在
//      `transport.type` 为 http/sse（否则无法连接），否则报错。
//
//   2. `WebTransportSchema.url` 与 `LocalHttpTransportSchema.url` 均
//      改为 `.optional()`；若缺失则不校验格式（交由 ensure 阶段处理）。
//
//   3. `OAuthAuthSchema` 改为只接受 `issuer`（`acquireUrl` 允许省略，
//      内部会默认取 `issuer`）：
//        ```jsonc
//        { "kind": "oauth", "issuer": "https://auth.example.com",
//          "description": "..." }
//        ```
//       `acquireUrl` 若显式给出则保留（部分服务商的授权页 ≠ issuer）。
//
//   4. OAuth 支持可选 `clientId` / `scopes` / `resource` /
//      `authorizationParams`，由 ensure 透传给 askSecrets。
//
//   5. 保持对旧 catalog JSON 的**完全向后兼容**——所有新字段都是"存在才生效"。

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

const NODE_PLATFORM_SET = new Set<string>(NODE_PLATFORMS);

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
    description: z.string().optional().default(""),
    placeholder: z.string().optional(),
});

/**
 * ✨ OAuth auth schema。
 *
 * 兼容性：
 *   - `acquireUrl` 允许省略（缺省 = issuer）；
 *   - `headerName` / `headerPrefix` 允许省略（默认 Bearer）；
 *   - `clientId` / `scopes` / `resource` / `authorizationParams` 可选。
 */
const OAuthAuthSchema = z
    .object({
        kind: z.literal("oauth"),
        issuer: z.string().url(),
        acquireUrl: z.string().url().optional(),
        description: z.string().optional().default(""),
        headerName: z.string().trim().min(1).optional(),
        headerPrefix: z.string().optional(),
        clientId: z.string().trim().min(1).optional(),
        scopes: z.array(z.string().trim().min(1)).optional(),
        resource: z.string().trim().min(1).optional(),
        authorizationParams: z.record(z.string(), z.string()).optional(),
    })
    .transform((value) => ({
        ...value,
        // 归一化：缺少 acquireUrl 时用 issuer 填充（UI 上统一"去授权"按钮）。
        acquireUrl: value.acquireUrl ?? value.issuer,
    }));

const AuthSchema = z.union([ApiKeyAuthSchema, OAuthAuthSchema]);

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
 * ✨ transport schema（web / local 共用）。
 *
 * `url` 可选——缺失时由 `ensure.ts` 走 `askSecrets` 收集。
 * `headers` 为额外静态请求头，会与 auth 注入结果合并。
 */
const WebTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1).optional(),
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

const LocalHttpTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    auth: AuthSchema.optional(),
});

/**
 * ✨ local schema。
 *
 * 与上一版差异：
 *   - `install` 改为 `.optional()`；
 *   - 追加 `.superRefine()` 做交叉校验：
 *       - `install` 缺失 + `transport` 也缺失 → 非法（stdio 无入口）；
 *       - `install` 缺失 + `transport.type` 为 http/sse → 合法（纯 web）；
 *   - **未**强制要求 `transport.auth` 与 `transport.url` 同时存在；
 *     "如何收集缺失值"是 `ensure.ts` 的职责，不是 schema 的职责。
 */
const LocalServerSchema = z
    .object({
        id: z.string().trim().min(1),
        name: z.string().trim().min(1).optional(),
        description: z.string().optional(),
        kind: z.literal("local"),
        platforms: PlatformsSchema,
        install: LocalInstallSchema.optional(),
        argvTemplate: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
        cwd: z.string().optional(),
        transport: LocalHttpTransportSchema.optional(),
    })
    .superRefine((value, ctx) => {
        if (!value.install) {
            // 无 install 时必须声明 http/sse transport，否则无入口。
            if (
                !value.transport ||
                (value.transport.type !== "http" &&
                    value.transport.type !== "sse")
            ) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["install"],
                    message:
                        "kind=local 且未提供 install 时，" +
                        "必须声明 transport.type = http|sse（否则无连接入口）",
                });
            }
            // 提示（非错误）：argvTemplate 在无 install 场景下不生效。
            if (value.argvTemplate && value.argvTemplate.length > 0) {
                Logger.warn(
                    `[MCP][catalog] ${value.id}: install 缺失，argvTemplate 将被忽略。`,
                );
            }
        }
    });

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
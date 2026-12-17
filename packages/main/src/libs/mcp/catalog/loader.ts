// packages/main/src/libs/mcp/catalog/loader.ts
//
// ── 本次改动 ────────────────────────────────────────────────
//
//   1. **`env` / `headers` / `authorizationParams` 值类型宽容**。
//      用户常写 `"PORT": 7788`、`"enabled": true`，
//      `z.record(z.string(), z.string())` 会直接把整个条目拒掉。
//      改为 `string | number | boolean`，写入前统一 `String(v)` 归一化。
//      运行时值类型仍是 `string`（types.ts 不动），
//      只放宽"配置源"侧的输入形态，下游不受影响。
//
//   2. `executable` 支持安全相对路径（上一轮已改，这里保留并注明）。
//   3. `LocalInstallSchema` 用 discriminatedUnion (上一轮已改)。
//   4. `name` 宽容 (上一轮已改)。
//   5. 增量加载 API (上一轮已改)。
//
//   新增 `StringCoerceRecord` 集中在一处；三个字段共用，避免规则分散。

import { configService } from "$libs/store/index.js";
import { dataCenter } from "$libs/utils/sys/data.js";
import Logger from "electron-log/main.js";
import fg from "fast-glob";
import { pathExists } from "fs-extra";
import { readFile } from "node:fs/promises";
import pMap from "p-map";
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

/**
 * ✨ 值类型宽容的 string 记录。
 *
 * 用于 `env` / `headers` / `authorizationParams` —— 用户凭直觉写
 * `"PORT": 7788` / `"enabled": true` 是高频场景，硬要求在 JSON 里
 * 手写 `"7788"` / `"true"` 是纯粹的心智摩擦。
 *
 * 归一化规则：
 *   - `string`：原样保留（不 trim，env 值里的空格可能是语义）；
 *   - `number`：`String(n)` —— `7788` → `"7788"`；`1.5` → `"1.5"`；
 *   - `boolean`：`String(b)` —— `true` → `"true"`；`false` → `"false"`。
 *
 * 输出类型是 `Record<string, string>`，与 `types.ts` 的声明严格对齐。
 * 下游（headers 合并、env 注入、OAuth 授权参数）拿到的仍是纯字符串。
 */
const StringCoerceValueSchema = z.union([
    z.string(),
    z.number(),
    z.boolean(),
]);

const StringCoerceRecord = z
    .record(z.string(), StringCoerceValueSchema)
    .transform((record) => {
        const out: Record<string, string> = {};
        for (const [key, value] of Object.entries(record)) {
            out[key] = typeof value === "string" ? value : String(value);
        }
        return out;
    });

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
    acquireUrl: z.url(),
    description: z.string().optional().default(""),
    placeholder: z.string().optional(),
});

const OAuthAuthSchema = z
    .object({
        kind: z.literal("oauth"),
        issuer: z.url(),
        acquireUrl: z.url().optional(),
        description: z.string().optional().default(""),
        headerName: z.string().trim().min(1).optional(),
        headerPrefix: z.string().optional(),
        clientId: z.string().trim().min(1).optional(),
        scopes: z.array(z.string().trim().min(1)).optional(),
        resource: z.string().trim().min(1).optional(),
        // ✨ 宽容值类型：`{ "prompt": "consent", "max_age": 3600, "offline": true }`
        authorizationParams: StringCoerceRecord.optional(),
    })
    .transform((value) => ({
        ...value,
        // 归一化：缺少 acquireUrl 时用 issuer 填充（UI 上统一"去授权"按钮）。
        acquireUrl: value.acquireUrl ?? value.issuer,
    }));

const AuthSchema = z.union([ApiKeyAuthSchema, OAuthAuthSchema]);

// ── executable 路径校验（保留上一轮改动） ──────────────────────

const EXECUTABLE_SEGMENT_PATTERN = /^[A-Za-z0-9._+-]+$/;

function isValidExecutablePath(value: string): boolean {
    if (!value) return false;
    if (value.startsWith("/") || value.startsWith("\\")) return false;
    if (/^[A-Za-z]:/.test(value)) return false;
    if (value.startsWith("~")) return false;

    const segments = value.split(/[\\/]+/);
    if (segments.length === 0) return false;

    for (const seg of segments) {
        if (!seg) return false;
        if (seg === "." || seg === "..") return false;
        if (!EXECUTABLE_SEGMENT_PATTERN.test(seg)) return false;
    }
    return true;
}

const ExecutableNameSchema = z
    .string()
    .trim()
    .min(1)
    .refine(isValidExecutablePath, {
        message:
            "executable 必须是安全的相对路径（字母 / 数字 / 点 / 下划线 / 加 / 减，" +
            "允许 / 分隔的目录段）；" +
            "不允许绝对路径（/... 或 C:\\...）、~ 前缀或 . / .. 段",
    });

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

// ── LocalInstallSchema（保留上一轮 discriminatedUnion） ────────

const LocalInstallSchemaInner = z.discriminatedUnion("via", [
    z.object({
        via: z.literal("package"),
        packageId: z.string().trim().min(1),
    }),
    z.object({
        via: z.literal("toolspec"),
        toolspecId: z.string().trim().min(1),
    }),
    z.object({
        via: z.literal("manager"),
        manager: z.enum(["uv", "npm"]),
        package: z.string().trim().min(1),
        executable: ExecutableNameSchema.optional(),
        executableMap: ExecutableMapSchema,
    }),
]);

const LocalInstallSchema = LocalInstallSchemaInner
    .superRefine((value, ctx) => {
        if (value.via !== "manager") return;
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
        if (value.via !== "manager") return value;
        if (value.executable?.trim()) return value;
        const map = value.executableMap;
        if (!map) return value;
        const platformExecutable =
            map[process.platform] ?? Object.values(map)[0];
        if (!platformExecutable) return value;
        return { ...value, executable: platformExecutable };
    });

// ── Transport / Server schemas ────────────────────────────────

const WebTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1).optional(),
    // ✨ 宽容值类型：`{ "X-Api-Version": 2, "X-Debug": true }`
    headers: StringCoerceRecord.optional(),
});

const WebServerSchema = z.object({
    id: z.string().trim().min(1),
    name: z.string().optional(),
    description: z.string().optional(),
    kind: z.literal("web"),
    platforms: PlatformsSchema,
    transport: WebTransportSchema,
    auth: AuthSchema.optional(),
});

const LocalHttpTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1).optional(),
    // ✨ 宽容值类型
    headers: StringCoerceRecord.optional(),
    auth: AuthSchema.optional(),
});

const LocalServerSchema = z
    .object({
        id: z.string().trim().min(1),
        name: z.string().optional(),
        description: z.string().optional(),
        kind: z.literal("local"),
        platforms: PlatformsSchema,
        install: LocalInstallSchema.optional(),
        argvTemplate: z.array(z.string()).optional(),
        // ✨ 宽容值类型：`{ "PORT": 7788, "DEBUG": true, "LOG": "info" }`
        env: StringCoerceRecord.optional(),
        cwd: z.string().optional(),
        transport: LocalHttpTransportSchema.optional(),
    })
    .superRefine((value, ctx) => {
        if (!value.install) {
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
        const trimmedName = entry.name?.trim();
        const name =
            trimmedName && trimmedName.length > 0 ? trimmedName : entry.id;
        const description = entry.description ?? "";
        return {
            ...entry,
            name,
            description,
        } as CatalogEntry;
    });

// ── 增量加载相关类型 ──────────────────────────────────────────

export interface CatalogSourceMeta {
    path: string;
    mtimeMs: number;
    size: number;
}

export type CatalogEntryWithSource = CatalogEntry & {
    _catalogSource?: CatalogSourceMeta;
};

export function stripCatalogSource(
    entry: CatalogEntryWithSource,
): CatalogEntry {
    const { _catalogSource, ...rest } = entry;
    return rest as CatalogEntry;
}

function attachSource(
    entry: CatalogEntry,
    source: CatalogSourceMeta,
): CatalogEntryWithSource {
    return { ...entry, _catalogSource: source };
}

function isPlatformSupported(entry: CatalogEntry): boolean {
    const list = entry.platforms;
    if (!list || list.length === 0) return true;
    return list.includes(process.platform);
}

// ── fast-glob + stats 扫描 ────────────────────────────────────

type FastGlobFileWithStats = {
    path: string;
    stats?: { mtimeMs: number; size: number };
};

async function scanJsonFiles(
    dirs: readonly string[],
): Promise<CatalogSourceMeta[]> {
    const out: CatalogSourceMeta[] = [];

    for (const dir of dirs) {
        if (!(await pathExists(dir))) {
            Logger.debug(`[MCP][catalog][loader] 目录不存在，跳过: ${dir}`);
            continue;
        }
        Logger.debug(`[MCP][catalog][loader] 开始扫描目录: ${dir}`);

        let files: FastGlobFileWithStats[];
        try {
            files = (await fg("*.json", {
                cwd: dir,
                onlyFiles: true,
                absolute: true,
                dot: false,
                stats: true,
            })) as unknown as FastGlobFileWithStats[];
        } catch (error) {
            Logger.warn(
                `[MCP][catalog] 扫描目录失败，已跳过: ${dir}`,
                error,
            );
            continue;
        }

        files.sort((a, b) => a.path.localeCompare(b.path));

        for (const f of files) {
            if (!f.stats) continue;
            out.push({
                path: f.path,
                mtimeMs: f.stats.mtimeMs,
                size: f.stats.size,
            });
        }
    }

    return out;
}

// ── 单文件读取 + 校验 ─────────────────────────────────────────

async function loadEntryFromFile(
    src: CatalogSourceMeta,
): Promise<CatalogEntryWithSource | undefined> {
    let raw: string;
    try {
        raw = await readFile(src.path, "utf8");
    } catch (error) {
        Logger.warn(`[MCP][catalog] 读取文件失败，已跳过: ${src.path}`, error);
        return undefined;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        Logger.warn(`[MCP][catalog] JSON 解析失败，已跳过: ${src.path}`, error);
        return undefined;
    }

    const result = CatalogEntrySchema.safeParse(parsed);
    if (!result.success) {
        Logger.warn(
            `[MCP][catalog] 条目校验失败，已跳过: ${src.path}`,
            result.error,
        );
        return undefined;
    }

    if (!isPlatformSupported(result.data)) {
        Logger.debug(
            `[MCP][catalog] 跳过不支持的平台条目: ${result.data.id} ` +
            `(platform=${process.platform}, ` +
            `supported=${JSON.stringify(result.data.platforms)}) — ${src.path}`,
        );
        return undefined;
    }

    return attachSource(result.data, src);
}

// ── 增量加载（主入口） ────────────────────────────────────────

export interface CatalogIncrementalLoadOptions {
    knownByPath?: ReadonlyMap<
        string,
        { mtimeMs: number; size: number; entry: CatalogEntryWithSource }
    >;
    concurrency?: number;
}

export interface CatalogIncrementalLoadStats {
    filesScanned: number;
    filesSkipped: number;
    filesRead: number;
    filesAccepted: number;
}

export interface CatalogIncrementalLoadResult {
    entries: CatalogEntryWithSource[];
    stats: CatalogIncrementalLoadStats;
}

function resolveConcurrency(override?: number): number {
    if (override && override > 0) return override;
    const raw = configService().get("concurrency");
    if (typeof raw === "number" && raw > 0) return raw;
    return 8;
}

export async function loadCatalogEntriesIncremental(
    dirs: readonly string[],
    options: CatalogIncrementalLoadOptions = {},
): Promise<CatalogIncrementalLoadResult> {
    const files = await scanJsonFiles(dirs);
    const stats: CatalogIncrementalLoadStats = {
        filesScanned: files.length,
        filesSkipped: 0,
        filesRead: 0,
        filesAccepted: 0,
    };

    const conc = resolveConcurrency(options.concurrency);
    const knownByPath = options.knownByPath;

    type LoadOutcome =
        | { kind: "skipped"; entry: CatalogEntryWithSource }
        | { kind: "loaded"; entry: CatalogEntryWithSource }
        | { kind: "dropped" };

    const outcomes = await pMap(
        files,
        async (src): Promise<LoadOutcome> => {
            const known = knownByPath?.get(src.path);
            if (
                known &&
                known.mtimeMs === src.mtimeMs &&
                known.size === src.size
            ) {
                return { kind: "skipped", entry: known.entry };
            }
            const loaded = await loadEntryFromFile(src);
            if (!loaded) return { kind: "dropped" };
            return { kind: "loaded", entry: loaded };
        },
        { concurrency: conc },
    );

    const merged = new Map<string, CatalogEntryWithSource>();
    for (const outcome of outcomes) {
        if (outcome.kind === "dropped") {
            stats.filesRead += 1;
            continue;
        }
        if (outcome.kind === "skipped") {
            stats.filesSkipped += 1;
        } else {
            stats.filesRead += 1;
            stats.filesAccepted += 1;
        }
        const entry = outcome.entry;
        if (merged.has(entry.id)) {
            Logger.warn(
                `[MCP][catalog] 重复的 catalog id，后写覆盖: ${entry.id} ` +
                `(${entry._catalogSource?.path ?? "?"})`,
            );
        }
        merged.set(entry.id, entry);
    }

    const ids = [...merged.keys()];
    Logger.debug(
        `[MCP][catalog][loader] 加载汇总: ` +
        `filesScanned=${stats.filesScanned}, filesSkipped=${stats.filesSkipped}, ` +
        `filesRead=${stats.filesRead}, filesAccepted=${stats.filesAccepted}, ` +
        `final=${ids.length}, ids=[${ids.join(", ")}]`,
    );

    return { entries: [...merged.values()], stats };
}

// ── 兼容层（外部 API 保持原样，返回纯 CatalogEntry[]） ────────

export async function loadCatalogEntriesFromDirs(
    dirs: readonly string[],
): Promise<CatalogEntry[]> {
    const { entries } = await loadCatalogEntriesIncremental(dirs);
    return entries.map(stripCatalogSource);
}

export async function loadCatalogEntriesFromDataCenter(): Promise<
    CatalogEntry[]
> {
    return loadCatalogEntriesFromDirs([
        dataCenter.pathInRes(MCP_CATALOG_DIR_NAME),
        dataCenter.pathInData(MCP_CATALOG_DIR_NAME),
    ]);
}

export async function loadCatalogEntriesFromDataCenterIncremental(
    options: CatalogIncrementalLoadOptions = {},
): Promise<CatalogIncrementalLoadResult> {
    return loadCatalogEntriesIncremental(
        [
            dataCenter.pathInRes(MCP_CATALOG_DIR_NAME),
            dataCenter.pathInData(MCP_CATALOG_DIR_NAME),
        ],
        options,
    );
}
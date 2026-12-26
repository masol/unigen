// packages/main/src/libs/mcp/catalog/loader.ts
//
// ── 本次改动 ────────────────────────────────────────────────
//
//   1. **`env` / `headers` / `authorizationParams` 值类型宽容**。
//   2. `executable` 支持安全相对路径。
//   3. `LocalInstallSchema` 用 discriminatedUnion。
//   4. `name` 宽容。
//   5. 增量加载 API。
//   6. `checkMisplacedInInstall` 检测误放字段。
//   7. `envMode: "replace" | "inherit"` 校验（默认 "inherit"）。
//   8. `projectScoped: z.boolean().optional().default(false)`。
//   9. ✨ **本轮（OAuth）**：
//      - `OAuthAuthSchema` 支持 `authorizationEndpoint` / `tokenEndpoint`
//        作为"核心字段"，`issuer` 变为**可选**；
//      - `clientId` 默认 `unigen`；
//      - `acquireUrl` 兜底为 `issuer ?? authorizationEndpoint`；
//      - loader 期间做一次 **OIDC Discovery**（只对"仅配置了 issuer 而
//        无完整 endpoints"的条目）；成功后把 endpoints 固写回 entry；
//        失败保留 issuer，由 ensure 阶段处理。
//   10. ✨ **本轮（installArgs）**：
//      - `LocalInstallSchema` 的 `manager` 分支新增可选 `installArgs: string[]`，
//        透传给 `uv tool install` / `npm install -g`。

import { configService } from "$libs/store/index.js";
import { discoverOAuthEndpoints } from "$libs/utils/openid/index.js";
import { dataCenter } from "$libs/utils/sys/data.js";
import Logger from "electron-log/main.js";
import fg from "fast-glob";
import { pathExists } from "fs-extra";
import { readFile } from "node:fs/promises";
import pMap from "p-map";
import { z } from "zod";
import type {
    CatalogEntry,
    CatalogWebOAuthAuth,
} from "./types.js";

export const MCP_CATALOG_DIR_NAME = "mcp_catalog";

const DEFAULT_OAUTH_CLIENT_ID = "unigen";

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
 * 值类型宽容的 string 记录（用于 env / headers / authorizationParams）。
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

/**
 * OAuth auth schema。
 *
 * 校验规则：
 *   - 至少需要一组：`issuer` **或** `authorizationEndpoint + tokenEndpoint`；
 *   - `authorizationEndpoint` 与 `tokenEndpoint` 必须成对出现（隔离"只填
 *     其一"这种容易误配的场景）。
 *
 * 默认值：
 *   - `clientId` 缺省 → `"unigen"`；
 *   - `acquireUrl` 缺省 → `issuer ?? authorizationEndpoint`。
 */
const OAuthAuthSchemaInner = z
    .object({
        kind: z.literal("oauth"),
        issuer: z.url().optional(),
        authorizationEndpoint: z.url().optional(),
        tokenEndpoint: z.url().optional(),
        acquireUrl: z.url().optional(),
        description: z.string().optional().default(""),
        headerName: z.string().trim().min(1).optional(),
        headerPrefix: z.string().optional(),
        clientId: z.string().trim().min(1).optional(),
        scopes: z.array(z.string().trim().min(1)).optional(),
        resource: z.string().trim().min(1).optional(),
        authorizationParams: StringCoerceRecord.optional(),
    });

const OAuthAuthSchema = OAuthAuthSchemaInner
    .superRefine((value, ctx) => {
        const hasIssuer = !!value.issuer;
        const hasAuthEndpoint = !!value.authorizationEndpoint;
        const hasTokenEndpoint = !!value.tokenEndpoint;
        const hasBothEndpoints = hasAuthEndpoint && hasTokenEndpoint;

        if (!hasIssuer && !hasBothEndpoints) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["issuer"],
                message:
                    "oauth 配置必须提供 issuer，或同时提供 authorizationEndpoint + tokenEndpoint",
            });
        }

        if (hasAuthEndpoint !== hasTokenEndpoint) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["authorizationEndpoint"],
                message:
                    "authorizationEndpoint 与 tokenEndpoint 必须同时提供（不能只提供其一）",
            });
        }
    })
    .transform((value) => ({
        ...value,
        // clientId 默认 unigen —— 未在 catalog 中指定时统一用该常量。
        clientId: value.clientId ?? DEFAULT_OAUTH_CLIENT_ID,
        // acquireUrl 兜底：优先使用显式配置 → issuer → authorizationEndpoint。
        acquireUrl:
            value.acquireUrl ?? value.issuer ?? value.authorizationEndpoint,
    }));

const AuthSchema = z.union([ApiKeyAuthSchema, OAuthAuthSchema]);

// ── executable 路径校验 ────────────────────────────────────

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

// ── LocalInstallSchema ────────────────────────────────────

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
        // ✨ 安装期参数透传：uv → `uv tool install ... <installArgs> <package>`；
        //    npm → `npm install -g ... <installArgs> <package>`。
        //    string[] 校验；空数组 / 缺省等价于无额外参数。
        installArgs: z.array(z.string()).optional(),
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

/**
 * `install` 内常见的"误放字段"名。
 */
const MISPLACED_IN_INSTALL_KEYS = [
    "argvTemplate",
    "args",
    "argTemplate",
    "env",
    "envMode",
    "projectScoped",
    "cwd",
    "transport",
    "platforms",
    "name",
    "description",
] as const;

/**
 * 在 zod 校验前扫描原始 `install` 对象，若发现本应放在 server 顶层的字段
 * 出现在内部，打一条带文件路径的 warning。
 */
function checkMisplacedInInstall(
    rawEntry: unknown,
    filePath: string,
): void {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        return;
    }
    const entryObj = rawEntry as Record<string, unknown>;
    const install = entryObj["install"];
    if (!install || typeof install !== "object" || Array.isArray(install)) {
        return;
    }
    const installObj = install as Record<string, unknown>;
    const misplaced = MISPLACED_IN_INSTALL_KEYS.filter((k) => k in installObj);
    if (misplaced.length === 0) return;

    Logger.warn(
        `[MCP][catalog] ${filePath}: install 内出现非法的顶层字段 ` +
        `[${misplaced.join(", ")}]。这些字段应放在 server 顶层` +
        `（与 id / kind 同级）而非 install 内。` +
        `当前会被忽略 —— 可能直接导致 stdio 启动时缺 argv / env / cwd，` +
        `进而表现为 "Connection closed"（例如 excel-mcp-server 缺少 ` +
        `"stdio" 子命令时会打印 usage 并退出）。` +
        `请把这些字段移到 server 顶层后重试。`,
    );
}

// ── Transport / Server schemas ─────────────────────────────

const WebTransportSchema = z.object({
    type: z.enum(["http", "sse"]),
    url: z.string().min(1).optional(),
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
        env: StringCoerceRecord.optional(),
        envMode: z.enum(["replace", "inherit"]).default("inherit"),
        /**
         * 是否按项目 cwd 隔离实例（默认 false，向后兼容）。
         * 详见 types.ts::CatalogLocalServer.projectScoped。
         */
        projectScoped: z.boolean().optional().default(false),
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

// ── 增量加载相关类型 ────────────────────────────────────────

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

// ── fast-glob + stats 扫描 ──────────────────────────────────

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
            files = (await fg("**/*.json", {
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

// ── OAuth discovery（loader 期间的一次尝试） ──────────────────

/**
 * 对 entry 上的 oauth 配置做一次"endpoint 补全"：
 *
 *   - 已有 authorizationEndpoint + tokenEndpoint → no-op；
 *   - 只给了 issuer → 做一次 OIDC discovery，把两个 endpoint 固写回 entry；
 *   - discovery 失败 → 保留 issuer，等 ensure 阶段重试。
 *
 * 为什么不在此抛出：
 *   loader 是"加载配置"的入口，discovery 是 network I/O。加载阶段失败
 *   就阻断整个 catalog 加载是不合理的；让 ensure 阶段做最终裁决更好。
 *
 * 性能保护：
 *   `discoverOAuthEndpoints` 内部做 30 分钟内存缓存 + 10 秒超时；
 *   loader 的 pMap 已经是并行的 → 多个 oauth server 的 discovery 是
 *   并发进行的。
 */
async function maybeResolveOAuthEndpoints(
    entry: CatalogEntry,
): Promise<CatalogEntry> {
    if (entry.kind === "web") {
        const auth = entry.auth;
        if (!auth || auth.kind !== "oauth") return entry;
        const resolved = await resolveOAuthAuthDiscovery(auth, entry.id);
        if (resolved === auth) return entry;
        return { ...entry, auth: resolved };
    }

    if (entry.kind === "local") {
        const t = entry.transport;
        if (!t) return entry;
        const auth = t.auth;
        if (!auth || auth.kind !== "oauth") return entry;
        const resolved = await resolveOAuthAuthDiscovery(auth, entry.id);
        if (resolved === auth) return entry;
        return {
            ...entry,
            transport: {
                ...t,
                auth: resolved,
            },
        };
    }

    return entry;
}

async function resolveOAuthAuthDiscovery(
    auth: CatalogWebOAuthAuth,
    serverId: string,
): Promise<CatalogWebOAuthAuth> {
    //
    if (auth.authorizationEndpoint && auth.tokenEndpoint) {
        return auth;
    }

    // schema 已拒绝"没有 issuer 且没有完整 endpoints"的组合；防御性返回。
    if (!auth.issuer) return auth;

    try {
        const endpoints = await discoverOAuthEndpoints(auth.issuer, {
            clientId: auth.clientId,
        });
        return {
            ...auth,
            authorizationEndpoint:
                auth.authorizationEndpoint ?? endpoints.authorizationEndpoint,
            tokenEndpoint:
                auth.tokenEndpoint ?? endpoints.tokenEndpoint,
        };
    } catch (e) {
        Logger.warn(
            `[MCP][catalog] (${serverId}) OAuth issuer discovery 失败；` +
            `保留 issuer 等待 ensure 阶段重试：` +
            `${e instanceof Error ? e.message : String(e)}`,
        );
        return auth;
    }
}

// ── 单文件读取 + 校验 ───────────────────────────────────────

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

    checkMisplacedInInstall(parsed, src.path);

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

    // ✨ loader 期间尝试做 issuer → endpoints 的换算。
    //   失败不阻断（保留 issuer，让 ensure 阶段重试）。
    const withEndpoints = await maybeResolveOAuthEndpoints(result.data);

    // ✨ installArgs 诊断（debug 级）：
    //
    //   1. 目的：确认 catalog 的 `install.installArgs` 已被 loader 接受
    //      （未被 zod strip、未被误放到别处）；
    //   2. 典型误解场景：用户把 `["--python", "3.12"]` 误写进
    //      `argvTemplate`（**运行期**参数，会拼进 `McpServerConfig.transport.args`
    //      传给 server 可执行文件本身）而不是 `install.installArgs`
    //      （**安装期**参数，才作用于 `uv tool install`）。这样会看到：
    //        - uv 仍按系统默认 Python err resolv（如 cadquery-mcp 报
    //          `no wheels with a matching Python ABI tag (cp315)`）；
    //        - 且若可执行文件不认 `--python`，还会在连接期再报一次错。
    //   3. 此日志仅在「local + manager + 有 installArgs」时出现 —— 不影响
    //      普通条目 / web 条目的日志噪声。
    const dbgInstall =
        withEndpoints.kind === "local" ? withEndpoints.install : undefined;
    if (
        dbgInstall &&
        dbgInstall.via === "manager" &&
        dbgInstall.installArgs &&
        dbgInstall.installArgs.length > 0
    ) {
        Logger.debug(
            `[MCP][catalog] ${withEndpoints.id}: installArgs=` +
            `${JSON.stringify(dbgInstall.installArgs)} ` +
            `(作用于 ${dbgInstall.manager} 安装命令；不与 argvTemplate 混淆) ` +
            `— ${src.path}`,
        );
    }

    return attachSource(withEndpoints, src);
}

// ── 增量加载（主入口） ──────────────────────────────────────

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

// ── 兼容层 ──────────────────────────────────────────────────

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
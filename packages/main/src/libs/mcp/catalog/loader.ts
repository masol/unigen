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
//
//   6. ✨ 新增 `checkMisplacedInInstall`：在 zod strip 之前，检测
//      `install` 内出现"本应放在 server 顶层"的字段
//      （argvTemplate / env / cwd / transport / platforms / name /
//      description / envMode）并打一条**带文件路径**的 warning。
//
//      背景（真实踩坑）：用户把 `argvTemplate: ["stdio"]` 写进
//      `install` 里，`LocalInstallSchemaInner` 的 manager 分支里没有这个
//      字段 → zod 默认 strip 静默吞掉 → `buildLocalConfig` 里 args 变成
//      `[]` → stdio 子进程 `excel-mcp-server` 缺少必填子命令，立即
//      打印 usage 退出 → `@ai-sdk/mcp` 只抛 "Connection closed"，
//      看不到 stderr 也看不到 argv 缺失。整个链路**没有任何日志**说
//      "字段放错了"。
//
//      本函数就是这个缺口的补丁：在 safeParse **之前**扫描原始对象，
//      命中误放字段即 warn（不拒绝 —— 保持向后兼容），并给出修复指引。
//      不动 zod 语义（不用 `.strict()`）—— 全局收紧风险太大。
//
//   7. ✨ `envMode: "replace" | "inherit"` 校验：
//      - **默认 `"inherit"`**（本轮变更，之前是 `"replace"`）；
//      - 用 zod `.default("inherit")` —— 缺失 / undefined 时补默认值；
//        返回类型非 optional（至少对 LocalServerSchema 的输出）；
//      - 加入 `MISPLACED_IN_INSTALL_KEYS`（防止误放进 install 内被静默 strip，
//        与 env / argvTemplate 一致处理）；
//      - 语义详见 `types.ts::CatalogLocalServer.envMode`：
//        Node.js `spawn(cmd, args, { env })` 的 `env` 是**替换**语义 ——
//        `@ai-sdk/mcp` / `StdioMCPTransport` 直接透传 `transport.env`，
//        一旦 catalog 里配了任意 env 键，`DISPLAY / PATH / HOME /
//        XDG_RUNTIME_DIR / LD_LIBRARY_PATH / LANG` 都会丢失。默认
//        `"inherit"` 让用户"只想给子进程加一个 env 键"时不会误丢整份
//        父进程环境；`"replace"` 留给故意要干净 env 的场景（显式 opt-in）。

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

/**
 * `install` 内常见的"误放字段"名。
 *
 * 这些字段在 {@link LocalServerSchema} 的 **顶层** 是合法的（与 id /
 * kind 同级），但放在 `install` 内不合理。用户心智上常以为"安装相关
 * 的都塞进 install"，结果：
 *
 *   1. `LocalInstallSchemaInner` 未声明这些字段；
 *   2. zod `.object()` 默认 strip 语义 → 字段被**静默丢弃**；
 *   3. 下游 `buildLocalConfig` 里 `entry.argvTemplate` 变成 undefined →
 *      `args = []` → stdio 子进程因为缺子命令（`stdio` / `streamable-http`）
 *      直接打印 usage 退出；
 *   4. `@ai-sdk/mcp` 只抛一个笼统的 `Connection closed`。
 *
 * ── 真实踩坑案例 ──
 *   `excel-mcp-server` 的 catalog 写了
 *   `install: { ..., "argvTemplate": ["stdio"] }` → argvTemplate 被 strip →
 *   stdio 启动无参数 → "error: the following arguments are required:
 *   transport" 打印到子进程 stderr（logger 看不到）→ Connection closed。
 *   没有任何日志指向"字段放错位置"。
 *
 * 本常量用于 {@link checkMisplacedInInstall} 在 safeParse **之前**拦截
 * 这类误放并打 warn —— **不拒绝**（保持向后兼容），让用户知道问题所在。
 *
 * ✨ `"envMode"` —— 与 `env` 一致处理：它属于 server 顶层，误放进
 *    `install` 内一样会被 strip，形成"环境继承模式没生效"的静默 bug。
 */
const MISPLACED_IN_INSTALL_KEYS = [
    "argvTemplate",
    "args",
    "argTemplate",
    "env",
    "envMode",
    "cwd",
    "transport",
    "platforms",
    "name",
    "description",
] as const;

/**
 * 在 zod 校验前扫描原始 `install` 对象，若发现本应放在 server 顶层的字段
 * 出现在内部，打一条**带文件路径**的 warning。
 *
 * 之所以放在 safeParse 之前（而不是 schema 的 superRefine 里）：
 *   - superRefine 拿到的对象已经过 strip，误放字段已丢失，无法检测；
 *   - 放在这层能拿到原始 parsed 对象，可用 `in` 精确判断"是否误放"；
 *   - 同时附上 `filePath`，让用户立刻能打开对应文件改。
 *
 * 语义：
 *   - **不**抛出 / **不**拒绝 —— 保持与既有 catalog 的向后兼容；
 *   - 只 warn，提示"这些字段会被忽略、请移到 server 顶层"；
 *   - 若 original 本身不是 object（例如 undefined / null / array），
 *     直接跳过（让后续 schema 层报告根对象类型错误）。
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
        // ✨ 环境变量继承模式（**默认 inherit**）：
        //   - "inherit"（缺省）：merge process.env + env；env 为空时返回
        //     undefined 走 spawn 默认继承；
        //   - "replace"：显式 opt-in，只用 env 字段（旧行为）。
        //   详见 `types.ts::CatalogLocalServer.envMode`。
        //
        //   使用 zod `.default("inherit")`：用户 JSON 里不写 → 输出是
        //   `"inherit"`（必填、非 optional）。因此从 catalog 读出的 entry
        //   运行时一定有值；但类型声明仍 `envMode?:` 以兼容旧数据（如从
        //   LanceDB 恢复的行），下游用 `?? "inherit"` 兜底。
        envMode: z.enum(["replace", "inherit"]).default("inherit"),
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

    // ✨ 在 zod strip 之前提示"字段放错位置" —— 否则 install.argvTemplate
    // 会被 zod 默认 strip 吞掉，下游连"args 为空"的现象都看不到原因。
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
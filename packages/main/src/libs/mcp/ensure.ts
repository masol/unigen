// packages/main/src/libs/mcp/ensure.ts
//
// ─────────────────────────────────────────────────────────────
// MCP 服务的"ensure"编排：从 catalog 到就绪。
// ─────────────────────────────────────────────────────────────
//
// ── 本轮改动（相对上一版）───────────────────────────────────
//
//   1. OAuth：不再强制要求 `auth.issuer`；支持用户直接提供
//      `authorizationEndpoint` + `tokenEndpoint`。两种配置组合都可用：
//        - 只提供 endpoints → 直接使用；
//        - 只提供 issuer   → ensure 阶段再次做 discovery（loader 期间
//                            已尝试过一次；仍失败则本次 ensure 期间重试）；
//        - 两者都提供      → endpoints 生效。
//      构建给 `askSecrets` 的 `SecretOAuthRequest` 会包含明确的两个 endpoint。
//   2. clientId 缺省时使用常量 `unigen`。
//   3. ✨ **installArgs 透传**：`ensureInlineManagedPackage` 把 catalog 的
//      `install.installArgs` 原样传给 `ensureWithSpec` → `PackageSpec.installArgs`
//      → `impl.install` 里的 `uv tool install` / `npm install -g`。
//      用于解决"安装期参数无法通过 argvTemplate 控制"的问题
//      （例如 cadquery-mcp 需要 `--python 3.12` 才能避开 cp315 无 wheel）。
//   4. ✨ **移除 `precondition` (prepare) 机制**：
//      `prepare/index.ts` 原先通过硬编码 `STRATEGIES` 数组 + `serverId` 匹配
//      给特定包（weixin-mcp）加"扫码登录"前置；用户确认 weixin-mcp 已移除
//      catalog、并明确"不为单独包添加规则" → 整个 `mcp/prepare/` 目录删除，
//      本文件移除相应的 `import` 与 `await prepareMcpServer(...)` 调用。
//      若未来有"通用前置条件"需求，应当通过 catalog 的**通用字段**（对所有
//      server 一致、可声明可配置）实现，而不是本文件里的硬编码调用。
//
// ── 历史内容（保留，仅头注微调以反映 OAuth / installArgs / 移除 prepare 变更）─
//
//   - ENV 占位符 / envMode 相关逻辑不变。
//   - 授权失败自动重收集、forbidden 语义、packages / coderuntime 集成等全部保留。
//
// ── env 占位符（runtime 语义审计）─────────────────────────────
//
//   ① 安装 / ensure 期：识别 `spec.env` 里整值形如 `||<key>||` 的占位符；
//      查 `DEPENDENCY_RESOLVERS[<key>]` → resolver.resolve(ctx)（内部做
//      `fs.stat().isFile()` 检查）。成功 → 回写真实路径 + 写 envDeps；
//      失败 → 抛错，占位符保留（下次重试）。
//
//   ② 运行 / exec 期：raw 透传；不校验、不替换占位符。
//
//   ③ 唯一的"运行时占位符检测"在 `migrateEnvIfPlaceholder`（ensure 期
//      一次性迁移，热路径上无开销）。

import { hasPlaceholderEnvValue } from "$libs/packages/env-placeholder.js";
import type { IProjectContext } from "$libs/project/type.js";
import { TOKEN_KEY_PREFIX, tokenStore } from "$libs/store/tokenstore.js";
import {
    discoverOAuthEndpoints,
    type OAuthEndpoints,
} from "$libs/utils/openid/index.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import {
    FORBIDDEN_SECRET,
    askSecrets,
    type SecretField,
    type SecretOAuthRequest,
} from "$libs/utils/ui/ask-secret.js";
import type { McpServerConfig } from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import {
    isCatalogWeb,
    type CatalogEntry,
    type CatalogLocalInstall,
    type CatalogLocalServer,
    type CatalogWebAuth,
    type CatalogWebOAuthAuth,
    type CatalogWebServer,
} from "./catalog/index.js";
import { getCatalogEntry } from "./catalog/store.js";
import { notifyMcpWarning } from "./notify.js";
import { stableStringify } from "./stable.js";
import type {
    McpEnsureOptions,
    McpToolBinding,
    McpToolDescriptor,
} from "./type.js";

import { acquireProject } from "$libs/project/acquire.js";
import {
    isCatalogLocalHttp,
    type CatalogLocalHttpTransport,
} from "./catalog/types.js";

const DEFAULT_OAUTH_CLIENT_ID = "unigen";

/**
 * 项目上下文（prj）需要注入到 MCP ensure 流程，以支持凭证弹窗。
 * 若 `McpEnsureOptions` 已声明 `prj`，本类型别名可移除。
 */
type McpEnsureOptionsWithProject = McpEnsureOptions & {
    prj?: IProjectContext;
};

function pickProject(options: McpEnsureOptions): IProjectContext | undefined {
    return (options as McpEnsureOptionsWithProject).prj;
}

function requireProjectContext(
    prj: IProjectContext | undefined,
): IProjectContext {
    return prj || acquireProject();
}

// ── 鉴权错误分类 ────────────────────────────────────────────

/**
 * 连接失败中"疑似授权 / 凭证问题"的特征。
 *
 * 设计取舍：
 *   - **不**包括网络类错误（timeout / ECONNREFUSED / ENOTFOUND）——
 *     网络抖动时弹窗重收凭证是无意义的；
 *   - **不**包括 404 / 5xx —— 这些通常是服务端 / 端点本身问题，
 *     重收凭证也没用；
 *   - `authenticat` 有意放宽（兼容常见错拼）。
 */
const AUTH_ERROR_PATTERNS: readonly RegExp[] = [
    /\b401\b/,
    /\b403\b/,
    /unauthori[sz]ed/i,
    /forbidden/i,
    /invalid.{0,20}(?:token|key|credential|bearer)/i,
    /authenticat/i,
    /access[\s_-]?denied/i,
    /\bexpired\b/i,
];

export function isAuthLikeError(err: unknown): boolean {
    const text = err instanceof Error ? err.message : String(err ?? "");
    if (!text) return false;
    for (const p of AUTH_ERROR_PATTERNS) {
        if (p.test(text)) return true;
    }
    return false;
}

// ── 存储 key ─────────────────────────────────────────────────

function storageKeyFor(catalogId: string): string {
    return `${TOKEN_KEY_PREFIX}mcp:catalog:${catalogId}`;
}

function storageKeyForUrl(catalogId: string): string {
    return `${storageKeyFor(catalogId)}:url`;
}

function storageKeyForToken(catalogId: string): string {
    return `${storageKeyFor(catalogId)}:token`;
}

function readToken(key: string): string | undefined {
    const v = tokenStore().get(key);
    if (typeof v !== "string" || v.length === 0) return undefined;
    return v;
}

function writeToken(key: string, value: string): void {
    tokenStore().setAtKey(key, value);
}

function checkForbidden(catalogId: string): void {
    const keys = [
        storageKeyFor(catalogId),
        storageKeyForToken(catalogId),
        storageKeyForUrl(catalogId),
    ];
    for (const k of keys) {
        if (tokenStore().get(k) === FORBIDDEN_SECRET) {
            throw new Error(
                `[MCP-Ensure] 该服务的连接信息已被标记为禁止自动获取` +
                `（##forbidden##）: ${catalogId}`,
            );
        }
    }
}

// ── identifier 解析 ──────────────────────────────────────────

export interface ParsedMcpIdentifier {
    serverId: string;
    toolName: string;
}

export function parseMcpIdentifier(
    identifier: string,
): ParsedMcpIdentifier | null {
    const trimmed = identifier.trim();
    if (!trimmed) return null;

    const full = /^mcp::([^:]+)::(.+)$/.exec(trimmed);
    if (full) {
        const serverId = full[1]!.trim();
        const toolName = full[2]!.trim();
        if (!serverId || !toolName) return null;
        return { serverId, toolName };
    }

    const standard = /^mcp:([^:*]+):([^:*]+)$/.exec(trimmed);
    if (standard) {
        const serverId = standard[1]!.trim();
        const toolName = standard[2]!.trim();
        if (!serverId || !toolName) return null;
        return { serverId, toolName };
    }

    return null;
}

// ── 单工具 / 批量入口 ────────────────────────────────────────

export async function ensureMcpToolByIdentifier(
    identifier: string,
    options: McpEnsureOptions = {},
): Promise<McpToolBinding | null> {
    const trimmed = identifier.trim();
    if (!trimmed) return null;

    const bulk = /^mcp:([^:*]+):\*$/.exec(trimmed);
    if (bulk) {
        const serverId = bulk[1]!.trim();
        if (!serverId) return null;
        await ensureMcpServer(serverId, options);
        await discoverToolsWithAuthRetry(serverId, options, "bulk");
        return null;
    }

    const parsed = parseMcpIdentifier(trimmed);
    if (!parsed) return null;

    const { serverId, toolName } = parsed;
    await ensureMcpServer(serverId, options);

    const descriptors = await discoverToolsWithAuthRetry(
        serverId,
        options,
        "single",
    );
    const found = descriptors.find((d) => d.name === toolName);
    if (!found) {
        Logger.warn(
            `[MCP-Ensure] server "${serverId}" 未暴露工具 "${toolName}"；` +
            `已发现 ${descriptors.length} 个: ` +
            descriptors.map((d) => d.name).join(", "),
        );
        return null;
    }

    return toBinding(serverId, found);
}

function buildLlmName(toolName: string): string {
    const sanitized = toolName.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!sanitized) return `mcp_tool_${Date.now().toString(36)}`;
    return sanitized.slice(0, 64);
}

function toBinding(
    serverId: string,
    descriptor: McpToolDescriptor,
): McpToolBinding {
    return {
        id: `mcp::${serverId}::${descriptor.name}`,
        name: descriptor.name,
        llmName: buildLlmName(descriptor.name),
        description: descriptor.description,
        source: "mcp",
        serverId,
        configFingerprint: descriptor.configFingerprint,
        tool: descriptor.tool,
    };
}

// ── server 级入口 ───────────────────────────────────────────

export async function ensureMcpServer(
    serverId: string,
    options: McpEnsureOptions = {},
): Promise<void> {
    const { configService } = await import("$libs/store/index.js");
    const existing = configService().getMcpServer(serverId);
    const prj = pickProject(options);

    Logger.debug(
        `[MCP-Ensure] 入口快照 serverId="${serverId}" reason="${options.reason ?? "-"}": ` +
        `configService.getMcpServer=${existing ? "hit" : "miss"}, ` +
        `enabled=${existing ? existing.enabled !== false : "n/a"}, ` +
        `prj=${prj ? "present" : "absent"}`,
    );

    // ── 场景 1 & 2：配置已存在 ─────────────────────────────
    if (existing) {
        if (existing.enabled !== false) {
            await selfHealLocalPackage(serverId, options);

            // env 占位符迁移（升级路径，非运行期校验）。
            // 见 `migrateEnvIfPlaceholder` 注释。返回 null = 无需迁移
            // （热路径：env 无占位符 / 已 resolved / 迁移未成功留待下次）。
            const migrated = await migrateEnvIfPlaceholder(serverId, existing);
            if (migrated) {
                configService().setMcpServer(migrated);
                await appLife.mcpRoute.upsertServer(migrated);
                Logger.info(
                    `[MCP-Ensure] ${serverId} 已把 env 占位符迁移为解析后的真实路径。`,
                );
            } else {
                await appLife.mcpRoute.upsertServer({
                    ...existing,
                    enabled: true,
                });
            }

            const states = await appLife.globalToolDB.listMcpServerStates();
            if (!states.has(serverId)) {
                const descriptors = await discoverToolsWithAuthRetry(
                    serverId,
                    options,
                    "ensure-sync",
                );
                await appLife.globalToolDB.replaceMcpServerTools(
                    serverId,
                    descriptors,
                );
            }
            return;
        }
        const ok = await requirePermission(
            "config",
            `启用 MCP 服务器「${existing.name ?? serverId}」(${serverId})。`,
            { title: "启用 MCP 服务器" },
        );
        if (!ok) {
            throw new Error(
                `[MCP-Ensure] 用户拒绝启用 MCP 服务器: ${serverId}`,
            );
        }
        const enabled: McpServerConfig = { ...existing, enabled: true };
        configService().setMcpServer(enabled);
        await appLife.mcpRoute.upsertServer(enabled);
        return;
    }

    // ── 场景 3：配置不存在 → 走 catalog ────────────────────
    const entry = await getCatalogEntry(serverId);

    if (!entry) {
        Logger.warn(
            `[MCP-Ensure] "${serverId}" 在 configService 与 catalog 中均不存在。` +
            `可能原因：` +
            `① catalog JSON 校验失败或未同步到 LanceDB（检查 store.ts / loader.ts 的 catalog 日志）；` +
            `② 当前平台（${process.platform}）不在该条目的 platforms 白名单内；` +
            `③ config 与 catalog 均无此 id（检查拼写 / 大小写）。`,
        );
        throw new Error(
            `[MCP-Ensure] 未知的 MCP server: "${serverId}"。` +
            `可能原因：` +
            `① 该 id 未在 catalog 中登记（检查 JSON 文件 id 拼写）；` +
            `② 当前平台（${process.platform}）不在该条目的 platforms 白名单内；` +
            `③ catalog JSON 存在校验错误（启动日志有 warn 可查）；` +
            `④ catalog 尚未同步到 LanceDB（检查 catalog 同步日志）。` +
            `也可以先在配置里手动添加该 server。`,
        );
    }

    const cfg = isCatalogWeb(entry)
        ? await buildWebConfig(prj, entry)
        : await buildLocalConfig(prj, entry);

    configService().setMcpServer(cfg);
    await appLife.mcpRoute.upsertServer(cfg);

    void syncToToolDB(serverId).catch((e) => {
        Logger.warn(
            `[MCP-Ensure] tooldb 同步失败: ${serverId}: ${getErrorMessage(e)}`,
        );
    });

    Logger.info(
        `[MCP-Ensure] 已配置 MCP server: ${serverId}` +
        (options.reason ? `（reason=${options.reason}）` : ""),
    );
}

// ── 关键修复：env 占位符解析后的「有效 env」 ───────────────────

/**
 * 取 server 的「有效 env」。
 *
 * 规则：
 *   - `via: "manager"`：从 `appLife.packages.getSpec(id)` 读 `spec.env`
 *     （**ensure 期 `#finalizeEnv` 解析后的**真实路径）；spec 无 env 时
 *     回退 `entry.env`；
 *   - 其它形态（package / toolspec / 无 install）：不存在 `#finalizeEnv`，
 *     直接返回 `entry.env`。
 */
async function resolveEffectiveEnv(
    entry: CatalogLocalServer,
): Promise<Record<string, string> | undefined> {
    const install = entry.install;
    if (!install || install.via !== "manager") {
        return entry.env;
    }

    const spec = await appLife.packages.getSpec(entry.id);
    if (!spec?.env) return entry.env;
    return spec.env;
}

/**
 * 应用 `envMode`：决定子进程 spawn 时是否继承 `process.env`。
 *
 * 语义（详见 `types.ts::CatalogLocalServer.envMode`）：
 *   - `"inherit"`（**默认**）：merge `process.env` + userEnv（userEnv 覆盖
 *     同名键）；**userEnv 为空 / 未声明时返回 `undefined`** —— 让 spawn 走
 *     默认继承；
 *   - `"replace"`（**显式 opt-in**）：只用 userEnv，保持历史行为。
 */
function applyEnvMode(
    entry: CatalogLocalServer,
    userEnv: Record<string, string> | undefined,
): Record<string, string> | undefined {
    const mode = entry.envMode ?? "inherit";

    if (mode === "replace") {
        return userEnv;
    }

    if (!userEnv || Object.keys(userEnv).length === 0) return undefined;
    return {
        ...(process.env as Record<string, string>),
        ...userEnv,
    };
}

/**
 * env 占位符「迁移」：修复「旧 config 里 env 还是 `||browser||`」的场景。
 *
 * 触发：`ensureMcpServer` 的 `existing` 分支（**ensure 期**，非运行期）。
 */
async function migrateEnvIfPlaceholder(
    serverId: string,
    existing: McpServerConfig,
): Promise<McpServerConfig | null> {
    const t = existing.transport;
    const currentEnv = t.env;
    if (!currentEnv) return null;
    if (!hasPlaceholderEnvValue(currentEnv)) return null;

    const specBefore = await appLife.packages.getSpec(serverId);
    if (specBefore?.env && !hasPlaceholderEnvValue(specBefore.env)) {
        return {
            ...existing,
            enabled: true,
            transport: {
                ...t,
                env: specBefore.env,
            } as McpServerConfig["transport"],
        };
    }

    const entry = await getCatalogEntry(serverId);
    if (!entry || isCatalogWeb(entry)) return null;
    const install = entry.install;
    if (!install || install.via !== "manager") return null;

    try {
        await resolveLocalCommand(entry);
    } catch (e) {
        Logger.warn(
            `[MCP-Ensure] ${serverId} env 迁移失败（resolveLocalCommand）: ` +
            getErrorMessage(e),
        );
        return null;
    }

    const specAfter = await appLife.packages.getSpec(serverId);
    const nextEnv = specAfter?.env;
    if (!nextEnv) return null;
    if (hasPlaceholderEnvValue(nextEnv)) return null;
    if (stableStringify(nextEnv) === stableStringify(currentEnv)) return null;

    return {
        ...existing,
        enabled: true,
        transport: {
            ...t,
            env: nextEnv,
        } as McpServerConfig["transport"],
    };
}

// ── 自愈：本地包联动检查 ────────────────────────────────────

async function selfHealLocalPackage(
    serverId: string,
    options: McpEnsureOptions,
): Promise<void> {
    const { configService } = await import("$libs/store/index.js");
    const cfg = configService().getMcpServer(serverId);
    if (!cfg) return;
    const localish =
        cfg.transport.type === "stdio" ||
        !!cfg.transport.prerequisiteCommand?.trim();
    if (!localish) return;

    const entry = await getCatalogEntry(serverId);
    if (!entry || isCatalogWeb(entry)) return;
    const local = entry as CatalogLocalServer;

    if (!local.install) return;

    try {
        const status = await resolveInstallFreshness(local);
        if (status === "fresh") return;
        if (status === "unknown") {
            Logger.info(
                `[MCP-Ensure] ${serverId} 依赖未安装，自动重新安装（reason=${options.reason ?? "ensure"}）。`,
            );
        } else {
            Logger.warn(
                `[MCP-Ensure] ${serverId} 依赖缺失（入口 ${describeInstallTarget(local.install)}），自动重新安装。`,
            );
        }

        await resolveLocalCommand(local);
    } catch (e) {
        Logger.warn(
            `[MCP-Ensure] ${serverId} 依赖自愈失败（忽略）: ${getErrorMessage(e)}`,
        );
    }
}

async function resolveInstallFreshness(
    entry: CatalogLocalServer,
): Promise<"fresh" | "stale" | "unknown"> {
    const install = entry.install;
    if (!install) return "fresh";

    if (install.via === "package") {
        const spec = await appLife.packages.getSpec(install.packageId);
        if (!spec) return "unknown";
        const status = await appLife.packages.resolveWithSpec(spec);
        return status.status === "ready" ? "fresh" : "stale";
    }

    if (install.via === "manager") {
        const spec = await appLife.packages.getSpec(entry.id);
        if (!spec) return "unknown";
        const status = await appLife.packages.resolveWithSpec(spec);
        return status.status === "ready" ? "fresh" : "stale";
    }

    try {
        const state = appLife.coderuntime.getState(install.toolspecId);
        return state?.state === "ready" ? "fresh" : "stale";
    } catch {
        return "unknown";
    }
}

// ── 授权失败自动重收集（lazy-only）─────────────────────────────

async function discoverToolsWithAuthRetry(
    serverId: string,
    options: McpEnsureOptions,
    reason: string,
): Promise<McpToolDescriptor[]> {
    let lastError: unknown;
    try {
        return await appLife.mcpRoute.discoverTools(serverId, {
            silent: true,
        });
    } catch (e) {
        lastError = e;
    }

    if (!isAuthLikeError(lastError)) {
        await notifyMcpWarning(
            serverId,
            `MCP 服务连接失败：${getErrorMessage(lastError)}。` +
            `该服务的工具将暂时不可用。`,
        );
        throw lastError;
    }

    const entry = await getCatalogEntry(serverId);
    if (!entry) {
        await notifyMcpWarning(
            serverId,
            `MCP 服务连接失败（疑似凭证问题），` +
            `但该服务不在 catalog 中，无法自动重新收集凭证。` +
            `请在配置中手动更新凭证。` +
            `原始错误: ${getErrorMessage(lastError)}`,
        );
        throw lastError;
    }

    const hasAuth = isCatalogWeb(entry)
        ? !!entry.auth
        : isCatalogLocalHttp(entry)
            ? !!entry.transport.auth
            : false;

    if (!hasAuth) {
        await notifyMcpWarning(
            serverId,
            `MCP 服务连接失败（疑似凭证问题），` +
            `但 catalog 条目未声明 auth，无法自动重新收集凭证。` +
            `原始错误: ${getErrorMessage(lastError)}`,
        );
        throw lastError;
    }

    const MAX_AUTH_RETRY = 5;
    let attempt = 0;

    while (true) {
        attempt++;
        if (attempt > MAX_AUTH_RETRY) {
            await notifyMcpWarning(
                serverId,
                `MCP 服务凭证已重新收集 ${MAX_AUTH_RETRY} 次仍未成功，` +
                `放弃重试。最后错误: ${getErrorMessage(lastError)}`,
            );
            throw lastError;
        }

        Logger.info(
            `[MCP-Ensure] [${reason}] 连接失败（疑似授权错误），` +
            `即将重新收集凭证（第 ${attempt}/${MAX_AUTH_RETRY} 次）: ${serverId}。` +
            `原错误: ${getErrorMessage(lastError)}`,
        );

        try {
            await repromptAndUpdateConfig(
                entry,
                options,
                lastError as Error,
            );
        } catch (repromptErr) {
            const finalMessage =
                `[MCP-Ensure] [${reason}] 重新收集凭证失败: ` +
                `${getErrorMessage(repromptErr)}。` +
                `原连接错误: ${getErrorMessage(lastError)}`;
            await notifyMcpWarning(serverId, finalMessage);
            throw new Error(finalMessage, { cause: repromptErr });
        }

        try {
            return await appLife.mcpRoute.discoverTools(serverId, {
                silent: true,
            });
        } catch (retryErr) {
            if (!isAuthLikeError(retryErr)) {
                const finalMessage =
                    `[MCP-Ensure] [${reason}] 更新凭证后连接仍失败: ` +
                    `${getErrorMessage(retryErr)}。` +
                    `第一次错误: ${getErrorMessage(lastError)}`;
                await notifyMcpWarning(serverId, finalMessage);
                throw new Error(finalMessage, { cause: retryErr });
            }
            Logger.warn(
                `[MCP-Ensure] [${reason}] 更新凭证后仍鉴权失败 ` +
                `（第 ${attempt}/${MAX_AUTH_RETRY} 次）: ${serverId}。` +
                `错误: ${getErrorMessage(retryErr)}`,
            );
            lastError = retryErr;
        }
    }
}

async function repromptAndUpdateConfig(
    entry: CatalogEntry,
    options: McpEnsureOptions,
    errorContext: Error,
): Promise<void> {
    const prj = pickProject(options);
    const project = requireProjectContext(prj);
    const { configService } = await import("$libs/store/index.js");
    const existing = configService().getMcpServer(entry.id);
    if (!existing) {
        throw new Error(
            `[MCP-Ensure] 无法重新收集凭证：配置不存在于 configService: ${entry.id}`,
        );
    }

    let transportType: "http" | "sse";
    let catalogUrl: string | undefined;
    let catalogHeaders: Record<string, string> | undefined;
    let auth: CatalogWebAuth | undefined;

    if (isCatalogWeb(entry)) {
        transportType = entry.transport.type;
        catalogUrl = entry.transport.url;
        catalogHeaders = entry.transport.headers;
        auth = entry.auth;
    } else if (isCatalogLocalHttp(entry)) {
        transportType = entry.transport.type;
        catalogUrl = entry.transport.url;
        catalogHeaders = entry.transport.headers;
        auth = entry.transport.auth;
    } else {
        throw new Error(
            `[MCP-Ensure] 无法重新收集凭证：catalog 条目不支持 auth 重收集: ${entry.id}`,
        );
    }

    const existingTransport = existing.transport;
    const initialUrl =
        existingTransport.type === "http" ||
            existingTransport.type === "sse"
            ? existingTransport.url
            : undefined;
    const existingHeaders =
        existingTransport.type === "http" ||
            existingTransport.type === "sse"
            ? existingTransport.headers
            : undefined;
    const initialToken = extractAuthTokenFromHeaders(
        existingHeaders,
        auth,
    );

    const { url, headers } = await resolveRemoteTransport(
        project,
        entry.id,
        entry.name,
        transportType,
        catalogUrl,
        catalogHeaders,
        auth,
        {
            forceReprompt: true,
            errorContext,
            initialUrl,
            initialToken,
        },
    );

    const newTransport = {
        ...existing.transport,
    } as Record<string, unknown>;
    newTransport.url = url;
    if (Object.keys(headers).length > 0) {
        newTransport.headers = headers;
    } else {
        delete newTransport.headers;
    }

    const newCfg: McpServerConfig = {
        ...existing,
        enabled: true,
        transport: newTransport as McpServerConfig["transport"],
    };

    configService().setMcpServer(newCfg);
    await appLife.mcpRoute.upsertServer(newCfg);

    Logger.info(
        `[MCP-Ensure] 已更新 MCP server 凭证并写入 tokenStore: ${entry.id}`,
    );
}

// ── web 配置 ────────────────────────────────────────────────

async function buildWebConfig(
    prj: IProjectContext | undefined,
    entry: CatalogWebServer,
): Promise<McpServerConfig> {
    const ok = await requirePermission(
        "config",
        `添加 web MCP 服务器「${entry.name}」(${entry.id})。`,
        { title: "添加 MCP 服务器" },
    );
    if (!ok) {
        throw new Error(
            `[MCP-Ensure] 用户拒绝添加 web MCP 服务器: ${entry.id}`,
        );
    }

    const { url, headers } = await resolveRemoteTransport(
        prj,
        entry.id,
        entry.name,
        entry.transport.type,
        entry.transport.url,
        entry.transport.headers,
        entry.auth,
    );

    return {
        id: entry.id,
        name: entry.name,
        enabled: true,
        transport: {
            type: entry.transport.type,
            url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
        },
    };
}

/**
 * 收集 / 复用远程 transport 的 url 与 headers。
 */
async function resolveRemoteTransport(
    prj: IProjectContext | undefined,
    id: string,
    name: string,
    type: "http" | "sse",
    catalogUrl: string | undefined,
    staticHeaders: Record<string, string> | undefined,
    auth: CatalogWebAuth | undefined,
    opts: {
        forceReprompt?: boolean;
        errorContext?: Error;
        initialUrl?: string;
        initialToken?: string;
    } = {},
): Promise<{
    url: string;
    headers: Record<string, string>;
}> {
    checkForbidden(id);

    const force = opts.forceReprompt === true;
    const trimmedCatalogUrl = catalogUrl?.trim();

    const cachedUrl =
        opts.initialUrl?.trim() ||
        readToken(storageKeyForUrl(id)) ||
        "";
    const cachedToken =
        opts.initialToken?.trim() ||
        readToken(storageKeyForToken(id)) ||
        readToken(storageKeyFor(id)) ||
        "";

    let url = trimmedCatalogUrl ?? "";
    let token = "";

    if (!force) {
        url = url || cachedUrl;
        if (auth) token = cachedToken;
    }

    const missingUrl = !url;
    const missingToken = !!auth && !token;

    if (!missingUrl && !missingToken) {
        return {
            url,
            headers: mergeAuthHeaders(staticHeaders, auth, token),
        };
    }

    if (missingUrl && !auth) {
        throw new Error(
            `[MCP-Ensure] "${id}" 的 catalog 未提供 url，且未声明 auth，` +
            `无法收集连接信息。请检查 catalog JSON 或联系维护者。`,
        );
    }

    const fields: SecretField[] = [];

    if (missingUrl) {
        fields.push({
            key: "url",
            label: "服务地址 URL",
            description: "MCP 服务端提供的连接地址。",
            placeholder: `${type}://example.com/mcp`,
            kind: "url",
            required: true,
        });
    }

    if (missingToken && auth) {
        if (auth.kind === "apiKey") {
            fields.push({
                key: "token",
                label: "API Key",
                placeholder: auth.placeholder ?? "sk-...",
                kind: "password",
                required: true,
                help: {
                    label: "打开获取 API Key 页面",
                    url: auth.acquireUrl,
                    icon: "external-link",
                },
                copyable: true,
                autocomplete: "off",
            });
        } else {
            fields.push({
                key: "token",
                label: "Access Token（手动粘贴，可选）",
                description:
                    "优先使用对话框中的 OAuth 授权；若授权不可用，可在此粘贴 access token。",
                placeholder: "粘贴 access token",
                kind: "password",
                required: false,
                advanced: true,
                help: {
                    label: "打开授权页",
                    url: auth.acquireUrl ?? auth.authorizationEndpoint ?? auth.issuer ?? "",
                    icon: "external-link",
                },
                copyable: true,
                autocomplete: "off",
            });
        }
    }

    if (fields.length === 0) {
        return {
            url,
            headers: mergeAuthHeaders(staticHeaders, auth, token),
        };
    }

    const initialValues: Record<string, string> = {};
    if (missingUrl && cachedUrl) initialValues.url = cachedUrl;
    if (missingToken && auth && cachedToken) {
        initialValues.token = cachedToken;
    }

    const baseDescription = auth?.description?.trim()
        ? auth.description
        : `请填写「${name}」的连接信息。`;

    const description = baseDescription;

    const title = opts.errorContext
        ? `更新 MCP 服务凭证：${name}`
        : `配置 MCP 服务：${name}`;

    const lastError = opts.errorContext
        ? {
            message: "上一次连接失败，请更新连接信息后重试。",
            detail: opts.errorContext.message,
            hint: "",
        }
        : undefined;

    let oauth: SecretOAuthRequest | undefined;
    if (missingToken && auth?.kind === "oauth") {
        // ✨ 解析 endpoints：优先用 loader 已换算的值；如仍缺失则在此
        //    阶段做一次 discovery（loader 期间的尝试可能因网络问题失败）。
        const endpoints = await resolveOAuthEndpointsForEnsure(auth, id);

        const acquireUrl =
            auth.acquireUrl ?? auth.issuer ?? endpoints.authorizationEndpoint;
        const clientId = auth.clientId?.trim() || DEFAULT_OAUTH_CLIENT_ID;

        oauth = {
            authorizationEndpoint: endpoints.authorizationEndpoint,
            tokenEndpoint: endpoints.tokenEndpoint,
            ...(auth.issuer ? { issuer: auth.issuer } : {}),
            ...(acquireUrl ? { acquireUrl } : {}),
            label: `使用 ${name} 授权`,
            description: auth.description || undefined,
            allowManualToken: true,
            clientId,
            ...(auth.scopes && auth.scopes.length > 0
                ? { scopes: auth.scopes }
                : {}),
            ...(auth.resource ? { resource: auth.resource } : {}),
            ...(auth.authorizationParams
                ? { authorizationParams: auth.authorizationParams }
                : {}),
        };
    }

    const result = await askSecrets(requireProjectContext(prj), {
        id: `mcp:${id}`,
        title,
        description,
        purpose: "连接信息仅保存在本机，用于建立 MCP 连接。",
        fields,
        ...(Object.keys(initialValues).length > 0
            ? { initialValues }
            : {}),
        ...(lastError ? { lastError } : {}),
        ...(oauth ? { oauth } : {}),
    });

    if (result.status === "rejected") {
        throw new Error(
            `[MCP-Ensure] 用户取消填写连接信息: ${id}`,
        );
    }
    if (result.status === "forbidden") {
        writeToken(storageKeyForUrl(id), FORBIDDEN_SECRET);
        writeToken(storageKeyForToken(id), FORBIDDEN_SECRET);
        throw new Error(
            `[MCP-Ensure] 用户禁止自动获取连接信息: ${id}`,
        );
    }

    if (missingUrl) {
        const v = (result.values.url ?? "").trim();
        if (!v) {
            throw new Error(
                `[MCP-Ensure] 用户提交的 URL 为空: ${id}`,
            );
        }
        url = v;
        writeToken(storageKeyForUrl(id), v);
    }

    if (missingToken && auth) {
        const oauthToken = result.oauth?.accessToken?.trim();
        const manualToken = (result.values.token ?? "").trim();
        const v = oauthToken || manualToken;
        if (!v) {
            throw new Error(
                `[MCP-Ensure] 用户未完成 OAuth 授权，也未提供手动凭证: ${id}`,
            );
        }
        token = v;
        writeToken(storageKeyForToken(id), v);
    }

    return {
        url,
        headers: mergeAuthHeaders(staticHeaders, auth, token),
    };
}

function extractAuthTokenFromHeaders(
    headers: Record<string, string> | undefined,
    auth: CatalogWebAuth | undefined,
): string | undefined {
    if (!headers || !auth) return undefined;

    const headerName =
        auth.kind === "apiKey"
            ? auth.headerName
            : auth.headerName ?? "Authorization";
    const raw = headers[headerName];
    if (!raw) return undefined;

    const prefix =
        auth.kind === "apiKey"
            ? auth.headerPrefix ?? ""
            : auth.headerPrefix ?? "Bearer ";
    const value =
        prefix && raw.startsWith(prefix)
            ? raw.slice(prefix.length)
            : raw;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function mergeAuthHeaders(
    staticHeaders: Record<string, string> | undefined,
    auth: CatalogWebAuth | undefined,
    token: string,
): Record<string, string> {
    const headers: Record<string, string> = { ...(staticHeaders ?? {}) };
    if (!auth) return headers;

    if (auth.kind === "apiKey") {
        headers[auth.headerName] =
            `${auth.headerPrefix ?? ""}${token}`;
        return headers;
    }

    const headerName = auth.headerName ?? "Authorization";
    const headerPrefix = auth.headerPrefix ?? "Bearer ";
    headers[headerName] = `${headerPrefix}${token}`;
    return headers;
}

// ── 本地 OAuth endpoints 解析 ────────────────────────────────

/**
 * 解析 OAuth endpoints（ensure 期）。
 *
 * 语义：
 *   1. 已有 `authorizationEndpoint + tokenEndpoint` → 直接使用；
 *   2. 无完整 endpoints、仅有 `issuer` → 做一次 OIDC Discovery；
 *      - loader 期间已经尝试过一次，这里再试（可能因网络问题失败过）；
 *   3. 都没有 → 抛错（schema 已经拒绝了这个组合；此处为防御性报错）。
 */
async function resolveOAuthEndpointsForEnsure(
    auth: CatalogWebOAuthAuth,
    serverId: string,
): Promise<OAuthEndpoints> {
    if (auth.authorizationEndpoint && auth.tokenEndpoint) {
        return {
            authorizationEndpoint: auth.authorizationEndpoint,
            tokenEndpoint: auth.tokenEndpoint,
        };
    }

    if (!auth.issuer) {
        throw new Error(
            `[MCP-Ensure] "${serverId}" 的 oauth 配置缺少 authorizationEndpoint` +
            `/tokenEndpoint，也未提供 issuer 用于 discovery。` +
            `请在 catalog 中直接配置这两个 endpoint。`,
        );
    }

    try {
        return await discoverOAuthEndpoints(auth.issuer, {
            clientId: auth.clientId,
        });
    } catch (e) {
        throw new Error(
            `[MCP-Ensure] "${serverId}" 的 OAuth discovery 失败：` +
            `${e instanceof Error ? e.message : String(e)}。` +
            `请在 catalog 中直接提供 authorizationEndpoint 与 tokenEndpoint。`,
            {
                cause: e
            }
        );
    }
}

// ── local 配置 ──────────────────────────────────────────────

async function buildLocalConfig(
    prj: IProjectContext | undefined,
    entry: CatalogLocalServer,
): Promise<McpServerConfig> {
    if (!entry.install) {
        if (!entry.transport) {
            throw new Error(
                `[MCP-Ensure] "${entry.id}" 既无 install 也无 transport，无法构建配置。`,
            );
        }
        return buildPureWebLocalConfig(prj, entry, entry.transport);
    }

    const installTarget = describeInstallTarget(entry.install);

    if (isCatalogLocalHttp(entry)) {
        return buildLocalWithHttpTransport(
            prj,
            entry,
            entry.transport,
            installTarget,
        );
    }

    const ok = await requirePermission(
        "config",
        `安装并启用本地 MCP 服务器「${entry.name}」(${entry.id})；` +
        `安装目标: ${installTarget}。`,
        { title: "安装本地 MCP 服务器" },
    );
    if (!ok) {
        throw new Error(
            `[MCP-Ensure] 用户拒绝安装本地 MCP 服务器: ${entry.id}`,
        );
    }

    const command = await resolveLocalCommand(entry);
    const effectiveEnv = await resolveEffectiveEnv(entry);
    const mergedEnv = applyEnvMode(entry, effectiveEnv);
    const args = entry.argvTemplate ?? [];

    const isPs1 = command.toLowerCase().endsWith(".ps1");
    if (isPs1) {
        return {
            id: entry.id,
            name: entry.name,
            enabled: true,
            transport: {
                type: "stdio",
                command:
                    process.platform === "win32"
                        ? "powershell.exe"
                        : "pwsh",
                args: [
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    command,
                    ...args,
                ],
                ...(mergedEnv ? { env: mergedEnv } : {}),
                ...(entry.cwd ? { cwd: entry.cwd } : {}),
            },
        };
    }

    return {
        id: entry.id,
        name: entry.name,
        enabled: true,
        transport: {
            type: "stdio",
            command,
            ...(args.length > 0 ? { args } : {}),
            ...(mergedEnv ? { env: mergedEnv } : {}),
            ...(entry.cwd ? { cwd: entry.cwd } : {}),
        },
    };
}

async function buildPureWebLocalConfig(
    prj: IProjectContext | undefined,
    entry: CatalogLocalServer,
    transport: CatalogLocalHttpTransport,
): Promise<McpServerConfig> {
    const ok = await requirePermission(
        "config",
        `添加 MCP 服务器「${entry.name}」(${entry.id})（无需安装，直接连 url）。`,
        { title: "添加 MCP 服务器" },
    );
    if (!ok) {
        throw new Error(
            `[MCP-Ensure] 用户拒绝添加 MCP 服务器: ${entry.id}`,
        );
    }

    const { url, headers } = await resolveRemoteTransport(
        prj,
        entry.id,
        entry.name,
        transport.type,
        transport.url,
        transport.headers,
        transport.auth,
    );

    return {
        id: entry.id,
        name: entry.name,
        enabled: true,
        transport: {
            type: transport.type,
            url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
        },
    };
}

async function buildLocalWithHttpTransport(
    prj: IProjectContext | undefined,
    entry: CatalogLocalServer,
    transport: CatalogLocalHttpTransport,
    installTarget: string,
): Promise<McpServerConfig> {
    const ok = await requirePermission(
        "config",
        `安装并启用本地 MCP 服务器「${entry.name}」(${entry.id})。\n` +
        `安装目标: ${installTarget}。\n` +
        `启动方式: 作为本地进程启动，并暴露 ${transport.type.toUpperCase()} ` +
        `接口${transport.url ? ` ${transport.url}` : ""}。`,
        { title: "安装本地 MCP 服务器" },
    );
    if (!ok) {
        throw new Error(
            `[MCP-Ensure] 用户拒绝安装本地 MCP 服务器: ${entry.id}`,
        );
    }

    const executablePath = await resolveLocalCommand(entry);

    const { url, headers } = await resolveRemoteTransport(
        prj,
        entry.id,
        entry.name,
        transport.type,
        transport.url,
        transport.headers,
        transport.auth,
    );

    const argv = entry.argvTemplate ?? [];
    const prerequisiteCommand =
        argv.length > 0
            ? `${executablePath} ${argv.join(" ")}`
            : executablePath;

    const effectiveEnv = await resolveEffectiveEnv(entry);
    const mergedEnv = applyEnvMode(entry, effectiveEnv);

    return {
        id: entry.id,
        name: entry.name,
        enabled: true,
        transport: {
            type: transport.type,
            url,
            ...(Object.keys(headers).length > 0
                ? { headers }
                : {}),
            prerequisiteCommand,
            ...(mergedEnv ? { env: mergedEnv } : {}),
            ...(entry.cwd ? { cwd: entry.cwd } : {}),
        },
    };
}

function describeInstallTarget(install: CatalogLocalInstall): string {
    switch (install.via) {
        case "package":
            return `package "${install.packageId}"`;
        case "toolspec":
            return `toolspec "${install.toolspecId}"`;
        case "manager":
            return `${install.manager} 包 "${install.package}"` +
                `（入口 ${install.executable}` +
                (install.executableMap
                    ? `; 平台覆盖 ${JSON.stringify(install.executableMap)}`
                    : "") +
                (install.installArgs && install.installArgs.length > 0
                    ? `; 安装期参数 ${JSON.stringify(install.installArgs)}`
                    : "") +
                `）`;
    }
}

async function resolveLocalCommand(
    entry: CatalogLocalServer,
): Promise<string> {
    const install = entry.install;
    if (!install) {
        throw new Error(
            `[MCP-Ensure] "${entry.id}" 未声明 install，不能调用 resolveLocalCommand。`,
        );
    }
    switch (install.via) {
        case "package":
            return ensurePackageInstalled(install.packageId);
        case "toolspec":
            return ensureToolspecInstalled(install.toolspecId);
        case "manager":
            return ensureInlineManagedPackage(entry, install);
    }
}

async function ensurePackageInstalled(packageId: string): Promise<string> {
    const status = await appLife.packages.ensure(packageId);
    if (status.status !== "ready" || !status.executablePath) {
        const detail =
            status.status === "failed" ? status.error : status.status;
        throw new Error(
            `[MCP-Ensure] 包安装失败: ${packageId}: ${detail}`,
        );
    }
    return status.executablePath;
}

async function ensureInlineManagedPackage(
    entry: CatalogLocalServer,
    install: Extract<CatalogLocalInstall, { via: "manager" }>,
): Promise<string> {
    const status = await appLife.packages.ensureWithSpec({
        id: entry.id,
        name: entry.name,
        manager: install.manager,
        package: install.package,
        executable: install.executable,
        ...(install.executableMap
            ? { executableMap: install.executableMap }
            : {}),
        // ✨ 安装期参数透传（uv / npm）。
        //    与 `argvTemplate` 的**运行期**参数语义不同，不要混用：
        //      - `installArgs` → `uv tool install --force <installArgs...>`
        //        或 `npm install -g ... <installArgs...>`；
        //      - `argvTemplate` → 最终 stdio transport 的 `args`，直接传给
        //        server 可执行文件本身。
        //    cadquery-mcp 场景：
        //      `installArgs: ["--python", "3.12"]`
        //      让 uv 用 Python 3.12 解析依赖（cadquery-ocp 只有 cp38..cp312
        //      的 wheel；系统默认 Python 3.15 下会直接抛
        //      `no wheels with a matching Python ABI tag (cp315)`）。
        ...(install.installArgs && install.installArgs.length > 0
            ? { installArgs: [...install.installArgs] }
            : {}),
        timeoutMs: 0,
        description: entry.description,
        ...(entry.env ? { env: entry.env } : {}),
    });
    if (status.status !== "ready" || !status.executablePath) {
        const detail =
            status.status === "failed" ? status.error : status.status;
        throw new Error(
            `[MCP-Ensure] 包安装失败（${install.manager} ${install.package}）: ${detail}`,
        );
    }
    return status.executablePath;
}

async function ensureToolspecInstalled(toolspecId: string): Promise<string> {
    const status = await appLife.coderuntime.ensureEngine(toolspecId);
    if (status.state !== "ready" || !status.executablePath) {
        throw new Error(
            `[MCP-Ensure] toolspec "${toolspecId}" 未能就绪 ` +
            `(state=${status.state}${status.lastError ? `, error=${status.lastError}` : ""}` +
            `)。` +
            `若该工具在「代码运行时」中未启用，请先在对应设置中启用后重试。`,
        );
    }
    return status.executablePath;
}

// ── 权限 ────────────────────────────────────────────────────

type RequiredPermission = "config" | "code" | "all";

async function requirePermission(
    required: RequiredPermission,
    reason: string,
    opts: { title?: string } = {},
): Promise<boolean> {
    try {
        const mod = await import("$libs/tooldb/tools/permit-util.js");
        return await mod.requirePermission(required, reason, opts);
    } catch (e) {
        Logger.warn(
            `[MCP-Ensure] 权限检查失败（按拒绝处理）: ${getErrorMessage(e)}`,
        );
        return false;
    }
}

// ── tooldb 同步（best-effort） ───────────────────────────────

async function syncToToolDB(serverId: string): Promise<void> {
    const { syncServerToToolDb } = await import("./sync.js");
    await syncServerToToolDb(
        appLife.mcpRoute,
        appLife.globalToolDB,
        serverId,
    );
}
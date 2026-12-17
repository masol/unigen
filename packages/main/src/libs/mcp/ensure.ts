// packages/main/src/libs/mcp/ensure.ts
//
// ─────────────────────────────────────────────────────────────
// MCP 服务的"ensure"编排：从 catalog 到就绪。
// ─────────────────────────────────────────────────────────────
//
// 职责：
//   - 用户调用 `mcp::<sid>::<tool>` 时，若 sid 尚未配置，或已配置但未启用，
//     自动完成"添加配置 / 启用 → 安装依赖(或安装包) → 建立连接"。
//   - 与 mcp/connection 层的连接池解耦：本文件只负责"配置就绪"，
//     调用 `mcpRoute.upsertServer` 后再由 pool 的懒加载机制接管。
//
// 关键边界：
//   - **不**静态 import `configService` / `coderuntime` / `packages` / `tooldb`：
//     一律走动态 import（冷路径、无性能问题、避免层间循环）。
//   - **不**直接修改 `codeRuntime.engines[id].enabled`。
//   - **不**直接操作 tooldb：best-effort，失败不影响 ensure 的成功性。
//   - **不**发**额外** UI 通知：`packages` 的 task-progress 通道负责进度；
//     MCP 的连接状态由连接池通过 `mcp-service` / `mcp-process` 广播。
//
// ── 自愈 ─────────────────────────────────────────────────────
//
//   已配置且启用的 server，如果 catalog 中声明了本地 install，
//   会检查依赖是否仍然就绪；缺失则自动重新安装。
//
// ── local + http/sse 支持 ────────────────────────────────────
//
//   catalog 的 local server 可以声明 `transport.type = http|sse`：
//     - 先安装依赖拿到 executablePath；
//     - 再收集 url / auth；
//     - 最后组装 `prerequisiteCommand`，由 PrerequisitePool 管理。
//
// ── 跳过安装（纯 web 形态）支持 ─────────────────────────────
//
//   `kind: "local"` 且 `install === undefined` 时，走 `buildPureWebLocalConfig`：
//   不安装、不起前置进程，直接把 transport 转成 `McpServerConfig`。
//
// ── OAuth auth 支持 ─────────────────────────────────────────
//
//   `auth.kind === "oauth"` 时，catalog 的 issuer / clientId / scopes /
//   resource / authorizationParams / acquireUrl 会传给 `askSecrets`。
//   UI 侧使用已接入的 OAuth 库完成授权，并在 accepted 结果中返回
//   `oauth.accessToken`。ensure 只把 access token 注入 header，
//   **不再**写 `transport.issuerUrl`，避免旧 client 防护误判。
//
// ── 动态 URL 支持 ───────────────────────────────────────────
//
//   `transport.url` 缺失时，通过 `resolveRemoteTransport` 一次性收集
//   url（以及 token 若需要）。收集结果写回 tokenStore：
//     - `<key>:url`
//     - `<key>:token`
//   下次 ensure 时命中则不再弹窗。
//
// ── 凭证收集：统一走 `askSecrets`（多值，带 prj）───────────────
//
//   本文件**不**使用单值旧接口——所有凭证收集统一走多值
//   `askSecrets(prj, options)`，保证 UI 侧有一处实现口径。
//   `prj` 是凭证弹窗所必需的上下文，通过 `McpEnsureOptions.prj` 透传；
//   若调用方未注入且最终需要弹窗，将在 `resolveRemoteTransport` 内
//   明确抛错，而不是静默失败。
//
// ── 授权失败时的交互顺序 ──────────────────────────────────────
//
//   1. **首次尝试**用 `silent: true`——失败时不弹 toast；
//   2. 若为鉴权类错误 → reprompt（弹窗）；用户提交后 `silent: true`
//      重试；仍鉴权失败则**继续弹窗**，直到用户取消 / 禁止 / 连接成功；
//   3. 只有**真正放弃**时才 `notifyMcpWarning` 报警（log + toast）。
//
// ── 授权失败自动重收集（lazy-only）─────────────────────────────
//
//   `discoverToolsWithAuthRetry` 只在 lazy 加载路径调用；boot 阶段
//   （`syncMcpToolsToToolDB` / `applyMcpChanges`）不触发。
//
// ── forbidden 语义 ──────────────────────────────────────────
//
//   `##forbidden##` 是"用户永不再问"的**显式标记**，存放在 tokenStore。
//   读取凭证的**任何**入口必须先调用 `checkForbidden(id)`，避免把
//   `##forbidden##` 当成真实值（历史 bug：当成合法 url 送进连接层）。

import type { IProjectContext } from "$libs/project/type.js";
import { TOKEN_KEY_PREFIX, tokenStore } from "$libs/store/tokenstore.js";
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
    type CatalogWebServer,
} from "./catalog/index.js";
import { getCatalogEntry } from "./catalog/store.js";
import { notifyMcpWarning } from "./notify.js";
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
    /authenticat/i, // authentication / authenticaton（含常见错拼）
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

/**
 * 读取 tokenStore 里的字符串值；空串 / 非 string 一律返回 undefined。
 *
 * **不加 `##forbidden##` 过滤**：由调用方通过 `checkForbidden` 显式
 * 检查，避免"读到毒值当成正常值"的隐性 bug。
 */
function readToken(key: string): string | undefined {
    const v = tokenStore().get(key);
    if (typeof v !== "string" || v.length === 0) return undefined;
    return v;
}

function writeToken(key: string, value: string): void {
    tokenStore().setAtKey(key, value);
}

/**
 * 检查三个相关 key 是否被标记为"用户禁止自动获取"。
 *
 * - 命中任一 → **抛错**（用户上次选"永不再问"，本次 ensure 失败）；
 * - 未命中 → 返回，调用方继续走正常流程。
 */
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
        // 主动校验一次（顺带触发疑似 401/403 的凭证重收集）。
        // 批量路径无法表达"server 全部工具"，因此调用方随后会自行
        // discoverTools；此处**尽早**暴露鉴权失败，避免调用方拿到 null
        // 后再打一次哑枪。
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
            await appLife.mcpRoute.upsertServer({ ...existing, enabled: true });

            // 只有当 tooldb 缺失该 server 的元数据时才尝试 discover。
            // 若已存在，说明上次同步成功（指纹一致），懒加载即可；
            // 真正的"发现错误"（如 401）会由 ensureMcpToolByIdentifier
            // 中的 discoverToolsWithAuthRetry 兜底并触发凭证重收集。
            //
            // 注意：不再 try/catch 吞错——若此处的 discover 失败，
            // 说明"连首启同步都无法完成"，属于必须让调用方感知的事故，
            // 应原样向上抛（`#connectEntry` 已通过 notifyMcpWarning
            // 给出 warn + toast）。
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

    // 后台落地到 tooldb（best-effort）。走 `syncServerToToolDb` 的 inflight
    // 去重锁，与 `bootMcpTools` 在同一时刻做同一件事时合并为一次
    // discover + replace；避免重复 IO（日志里原本连续出现多次
    // "[ToolDB] MCP [...] 已替换元数据：upsert 1"）。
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

// ── 自愈：本地包联动检查 ────────────────────────────────────
//
// 与 transport 模式无关。install 缺失（纯 web 形态）→ 无需自愈，直接返回。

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

// ── 授权失败自动重收集（lazy-only，按"尝试→收集→重试"循环）────

/**
 * 以「先尝试 → 再收集凭证 → 再重试」的顺序发现工具。
 *
 * ── 交互顺序 ────────────────────────────────────────────────
 *
 *   1. 首次尝试 silent（失败不弹 toast）；
 *   2. auth-like 错误 → reprompt 弹窗；用户提交后 silent 重试；
 *      仍 auth-like → **继续弹窗**……直到用户取消 / 禁止 / 成功；
 *   3. 只有最终放弃时才 notifyMcpWarning 报警（log + toast）。
 *
 *   这样用户"输对了就一次成功"，在正常路径下**不会**先看到一个错误的
 *   toast；只有在彻底失败时才报警。
 *
 * ★ `MAX_AUTH_RETRY` 只在"用户反复输入错误但从不取消"时触发，属于
 *   安全阀，防止极端场景无限弹窗。正常路径远小于该上限。
 *
 * **只在 lazy 加载路径调用**：本函数可能触发 `askSecrets` 弹窗，
 * boot / applyMcpChanges 路径禁止使用。
 */
async function discoverToolsWithAuthRetry(
    serverId: string,
    options: McpEnsureOptions,
    reason: string,
): Promise<McpToolDescriptor[]> {
    // ── 1) 首次尝试（silent）：先尝试，暂不打扰用户 ──
    let lastError: unknown;
    try {
        return await appLife.mcpRoute.discoverTools(serverId, {
            silent: true,
        });
    } catch (e) {
        lastError = e;
    }

    // ── 2) 非鉴权类错误 → 没有凭证可重收，直接报警并抛出 ──
    if (!isAuthLikeError(lastError)) {
        await notifyMcpWarning(
            serverId,
            `MCP 服务连接失败：${getErrorMessage(lastError)}。` +
            `该服务的工具将暂时不可用。`,
        );
        throw lastError;
    }

    // ── 3) 校验 catalog + auth 声明：无法重收集 → 报警并抛出 ──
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

    // ── 4) reprompt ←→ retry 循环 ──
    //
    // 退出条件（都会先 notifyMcpWarning 再 throw）：
    //   - 用户取消 / 禁止重收集（repromptAndUpdateConfig 抛错）；
    //   - 更新后错误变成非鉴权类（凭证不是根因）；
    //   - 达到 MAX_AUTH_RETRY（安全阀）。
    // 唯一成功路径：重试一次就通过 → 直接 return。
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
            // 用户取消 / 禁止 / 无法重新收集 —— **最终失败点**。
            // 只有到这里，才"报警"（toast + log）。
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
                // 凭证更新后错误变了（不再是鉴权问题）——
                // 继续弹窗也无意义，报警并抛出。
                const finalMessage =
                    `[MCP-Ensure] [${reason}] 更新凭证后连接仍失败: ` +
                    `${getErrorMessage(retryErr)}。` +
                    `第一次错误: ${getErrorMessage(lastError)}`;
                await notifyMcpWarning(serverId, finalMessage);
                throw new Error(finalMessage, { cause: retryErr });
            }
            // 仍是鉴权类错误 —— 用户可能填错，继续循环、再次弹窗。
            Logger.warn(
                `[MCP-Ensure] [${reason}] 更新凭证后仍鉴权失败 ` +
                `（第 ${attempt}/${MAX_AUTH_RETRY} 次）: ${serverId}。` +
                `错误: ${getErrorMessage(retryErr)}`,
            );
            lastError = retryErr;
        }
    }
}

/**
 * 携带上次错误重新收集凭证，并更新 configService + tokenStore。
 *
 * - 仅支持 kind: web / kind: local 且 transport.type 为 http|sse 的条目
 *   （其余形态没有 auth 概念，调用方已通过 hasAuth 预检排除）。
 * - 保留 `existing.transport` 中除 url / headers 外的所有字段
 *   （如 `prerequisiteCommand` / `env` / `cwd`）。
 * - 写入 `tokenStore` 的 key 与 `resolveRemoteTransport` 的
 *   force 分支保持一致（`<id>:url` / `<id>:token`）。
 */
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

    // 保留既有 transport 结构，只更新 url 和 headers；
    // 移除 headers 时不写 `undefined` 字段，避免 stableStringify
    // 把 undefined 序列化进指纹，导致配置"无谓变化"。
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
 * 收集/复用远程 transport 的 url 与 headers。
 *
 * 输入：
 *   - `prj`：凭证弹窗所需的项目上下文（仅在需要弹窗时才强制要求）；
 *   - `catalogUrl`：catalog 声明的 url（可选）；
 *   - `staticHeaders`：catalog 声明的静态头（可选）；
 *   - `auth`：鉴权声明（可选）；
 *   - `opts.forceReprompt`：true 时忽略 tokenStore 缓存、强制重新收集；
 *     catalog 已声明的 url 仍沿用（canonical），token 一律重新收集。
 *   - `opts.errorContext`：上次失败的错误对象；作为独立 lastError 展示。
 *   - `opts.initialUrl` / `opts.initialToken`：上次配置中的旧值，
 *     仅用于本次弹窗预填，不参与真实填充决策。
 *
 * 输出：
 *   - `url`：**保证有值**——来自 catalog 或 askSecrets 收集；
 *   - `headers`：合并 auth 结果后的 headers。
 *
 * 收集策略：
 *   1. url：catalog 有 → 直接用（即使 `forceReprompt`）；
 *      否则读 tokenStore（非 force）；再否则进入 askSecrets。
 *   2. token：
 *        - 有 auth → 读 tokenStore（新 key → 旧 key 回退；force 时跳过）；
 *        - 已有 → 直接用；
 *        - 无 → askSecrets。
 *   3. **失败的组合**：
 *        - catalog 里 url 与 auth 都缺失 → 无法弹窗（无字段），**抛错**。
 *        - catalog 有 url 但 auth 缺失 → 无凭证可收集，直接返回。
 *
 * 【关键】始终调用多值 `askSecrets(prj, options)`，即使只需要一个字段。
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
    // 早期 forbidden 检查：用户上次选"永不再问"时，本次直接失败。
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
        // 兼容旧 key：历史 catalog 把 token 存在不带后缀的 key 上。
        readToken(storageKeyFor(id)) ||
        "";

    // ── 1) 尝试从 tokenStore 读回（force 时跳过，强制重新收集）──
    let url = trimmedCatalogUrl ?? "";
    let token = "";

    if (!force) {
        url = url || cachedUrl;
        if (auth) token = cachedToken;
    }
    // force 模式：只保留 catalog 声明的 url；token 一律清空，强制收集。

    // ── 2) 若还缺值 → 走 askSecrets（一次弹窗）──
    const missingUrl = !url;
    const missingToken = !!auth && !token;

    // 无任何缺失 → 直接返回。
    if (!missingUrl && !missingToken) {
        return {
            url,
            headers: mergeAuthHeaders(staticHeaders, auth, token),
        };
    }

    // 无值可收集的失败组合：url 缺失且无 auth（token 也无需）。
    if (missingUrl && !auth) {
        throw new Error(
            `[MCP-Ensure] "${id}" 的 catalog 未提供 url，且未声明 auth，` +
            `无法收集连接信息。请检查 catalog JSON 或联系维护者。`,
        );
    }

    // ── 3) 组装待收集字段 ──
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
                    url: auth.acquireUrl,
                    icon: "external-link",
                },
                copyable: true,
                autocomplete: "off",
            });
        }
    }

    // 防御性：理论上 missingUrl || missingToken 已保证 fields 非空。
    // 若走到这（极端组合）则直接返回当前推导值，不弹窗。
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
        oauth = {
            issuer: auth.issuer,
            acquireUrl: auth.acquireUrl,
            label: `使用 ${name} 授权`,
            description: auth.description || undefined,
            allowManualToken: true,
            ...(auth.clientId ? { clientId: auth.clientId } : {}),
            ...(auth.scopes && auth.scopes.length > 0
                ? { scopes: auth.scopes }
                : {}),
            ...(auth.resource ? { resource: auth.resource } : {}),
            ...(auth.authorizationParams
                ? { authorizationParams: auth.authorizationParams }
                : {}),
        };
    }

    // 真正需要弹窗时才要求 prj —— 命中缓存 / catalog 直连不弹窗，因此不阻塞。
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
        // 双字段场景下整体标记为 forbidden——避免"只填 url 不填 token"
        // 或反之。下一次 ensure 直接报错，不再弹窗。
        writeToken(storageKeyForUrl(id), FORBIDDEN_SECRET);
        writeToken(storageKeyForToken(id), FORBIDDEN_SECRET);
        throw new Error(
            `[MCP-Ensure] 用户禁止自动获取连接信息: ${id}`,
        );
    }

    // ── 4) 消费返回值 ──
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

/**
 * 从已有 headers 中反解出认证 token，用于重新收集凭证时预填旧值。
 *
 * 仅作为 UI 预填，不参与真实鉴权判断。
 */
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

/**
 * 合并静态头与 auth 结果。
 *
 * 顺序：先 `staticHeaders`，后 auth 注入（后者覆盖前者）。
 *
 * 各 kind 的处理：
 *   - apiKey：`<headerName>: <headerPrefix ?? ""> + token`；
 *   - oauth：`<headerName ?? "Authorization">: <headerPrefix ?? "Bearer "> + token`；
 *   - 无 auth → 直接返回 staticHeaders。
 */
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

// ── local 配置 ──────────────────────────────────────────────

async function buildLocalConfig(
    prj: IProjectContext | undefined,
    entry: CatalogLocalServer,
): Promise<McpServerConfig> {
    // ── 分词 1：install 缺失 = 纯 web ──
    if (!entry.install) {
        if (!entry.transport) {
            throw new Error(
                `[MCP-Ensure] "${entry.id}" 既无 install 也无 transport，无法构建配置。`,
            );
        }
        return buildPureWebLocalConfig(prj, entry, entry.transport);
    }

    const installTarget = describeInstallTarget(entry.install);

    // ── 分词 2：install 存在 + http/sse transport ──
    if (isCatalogLocalHttp(entry)) {
        return buildLocalWithHttpTransport(
            prj,
            entry,
            entry.transport,
            installTarget,
        );
    }

    // ── 分词 3：install 存在 + stdio（旧行为）──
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
                ...(entry.env ? { env: entry.env } : {}),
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
            ...(entry.env ? { env: entry.env } : {}),
            ...(entry.cwd ? { cwd: entry.cwd } : {}),
        },
    };
}

/**
 * 纯 web 形态（kind: local + 无 install + transport http/sse）。
 *
 * 行为与 `buildWebConfig` 大体一致，差异：
 *   - 权限提示文案仍是"本地 MCP 服务器"（因为 kind 还是 local）；
 *   - 不安装、不起前置进程；
 *   - 复用 `resolveRemoteTransport` 收集 url / token。
 */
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

/**
 * 本地 server 的"前置进程 + http/sse"构建路径。
 *
 * 与纯 web 的差异：
 *   - **先**安装依赖拿 executablePath；
 *   - **再**收集 url / auth；
 *   - **最后**组装 prerequisiteCommand。
 *
 * 这样"安装失败"不会走到凭证收集（避免让用户白填）。
 */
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

    // 1. 安装依赖。
    const executablePath = await resolveLocalCommand(entry);

    // 2. 收集 url / headers。
    const { url, headers } = await resolveRemoteTransport(
        prj,
        entry.id,
        entry.name,
        transport.type,
        transport.url,
        transport.headers,
        transport.auth,
    );

    // 3. 组装前置命令。
    const argv = entry.argvTemplate ?? [];
    const prerequisiteCommand =
        argv.length > 0
            ? `${executablePath} ${argv.join(" ")}`
            : executablePath;

    // 4. 组装 transport。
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
            ...(entry.env ? { env: entry.env } : {}),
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
        timeoutMs: 0,
        description: entry.description,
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
            `(state=${status.state}${status.lastError ? `, error=${status.lastError}` : ""
            })。` +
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

/**
 * 后台落地到 tooldb。
 *
 * 通过 `sync.ts` 的 `syncServerToToolDb` 走 **inflight 去重锁**：
 *   - `ensureMcpServer` 场景 3 的 fire-and-forget sync 与
 *     `bootMcpTools` 的 missing 补齐在同一时刻发起时，
 *     只执行一次 discover + replace；
 *   - 若某条 `syncServerToToolDb` 已在 run，本次调用只是 `await`
 *     同一个 Promise，不重复 IO（对应日志里原本连续出现的多次
 *     "[ToolDB] MCP [...] 已替换元数据：upsert 1"）。
 *
 * 为什么用动态 import：与 ensure.ts 其它动态 import 保持风格一致，
 * 同时避免未来 sync.ts 若引入重量级依赖时影响本模块加载。
 */
async function syncToToolDB(serverId: string): Promise<void> {
    const { syncServerToToolDb } = await import("./sync.js");
    await syncServerToToolDb(
        appLife.mcpRoute,
        appLife.globalToolDB,
        serverId,
    );
}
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
//   - **不**修改 `codeRuntime.engines[id].enabled`（那是代码运行时 UI 的
//     用户意图）；toolspec 若因未启用而失败，我们**报错**并提示用户去启用，
//     而**不**越权改动。
//   - **不**直接操作 tooldb：tooldb 的持久化是下游的、非阻塞的（best-effort），
//     失败不影响本次 ensure 的成功性。
//
// identifier 格式（**三种形态**，与 `$libs/blueprint/capability/local/ensure.ts`
// 的 `isMcpIdentifier` / `extractServerId` 完全一致）：
//
//   1. 单工具 · 完整   `mcp::<sid>::<name>`
//      sid / name 可含冒号；老格式，向后兼容。
//
//   2. 单工具 · 标准   `mcp:<sid>:<name>`
//      日常推荐；与批量 `mcp:<sid>:*` 同构，作者心智负担最低。
//
//   3. server 批量     `mcp:<sid>:*`
//      "确保该 server 就绪"，不返回具体 tool；调用方（如
//      `local/ensure.ts` 的 bulk 分支）随后自行 `discoverTools(serverId)`。
//
//   不支持的形态（`mcp:<name>` 简写 —— 无法反推 serverId；
//   `mcpq:*:*` 批量正则 —— loader 侧已拦截）一律返回 null。
//
// 权限策略（按 `permit-util.ts` 严格偏序 default < config < code < all）：
//   本文件所有"改变 unigen 状态"的动作统一走 `config` 权限：
//     - 启用已存在的 MCP 配置：`config`
//     - web 新增（仅配置 + tokenStore）：`config`
//     - local 新增（含安装包 / 安装 toolspec）：`config`
//       —— 按用户明确要求：安装是"MCP 配置层替用户配好"，不额外叠加 `code`。
//          实际执行（MCP server 进程、cli）的权限边界由 coderuntime / packages
//          自身负责，不在本层重复申请。
//
// 凭证策略：
//   - 唯一真源是 `tokenStore`；
//   - storage key 由 catalog id 派生（`key:v1:mcp:catalog:<id>`），跨启动稳定；
//   - `##forbidden##` 表示"用户永久禁止自动获取"，后续直接失败不再弹窗；
//   - 用户"拒绝"仅本次放弃（不写任何东西），下次 ensure 仍会重新询问。

import { tokenStore } from "$libs/store/tokenstore.js";
import { FORBIDDEN_SECRET, askSecret } from "$libs/utils/ui/ask-secret.js";
import type { McpServerConfig } from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import {
    getCatalogEntry,
    isCatalogWeb,
    type CatalogLocalServer,
    type CatalogWebApiKeyAuth,
    type CatalogWebServer,
} from "./catalog/index.js";
import { mcpRoute } from "./route.js";
import type {
    McpEnsureOptions,
    McpToolBinding,
    McpToolDescriptor,
} from "./type.js";

// `tokenStore.get` 需要带前缀的完整 key；`setAtKey` 内部自动加前缀，
// 因此 storageKey 与 setAtKey 的入参是同一个带前缀的 key（不做二次转换）。
const STORE_KEY_PREFIX = "key:v1:" as const;

function storageKeyFor(catalogId: string): string {
    return `${STORE_KEY_PREFIX}mcp:catalog:${catalogId}`;
}

// ── identifier 解析 ──────────────────────────────────────────

export interface ParsedMcpIdentifier {
    serverId: string;
    toolName: string;
}

/**
 * 解析 mcp 形态的 identifier（**仅单工具**，不处理 bulk / 简写）。
 *
 * 支持：
 *   `mcp::<serverId>::<toolName>`   完整格式，serverId / toolName 均可含冒号；
 *   `mcp:<serverId>:<toolName>`     标准格式，serverId / toolName 均不含冒号。
 *
 * **不处理**（返回 null，由上层按语义分流）：
 *   `mcp:<serverId>:*`              批量语法，由 `ensureMcpToolByIdentifier`
 *                                   单独识别后交给 `ensureMcpServer`；
 *   `mcp:<toolName>`                简写形态，无法反推 serverId；
 *   `mcpq:*:*`                      批量正则（loader 侧已拦截）；
 *   `builtin::xxx`                  非 MCP。
 */
export function parseMcpIdentifier(
    identifier: string,
): ParsedMcpIdentifier | null {
    const trimmed = identifier.trim();
    if (!trimmed) return null;

    // 完整格式：mcp::<sid>::<name>
    const full = /^mcp::([^:]+)::(.+)$/.exec(trimmed);
    if (full) {
        const serverId = full[1]!.trim();
        const toolName = full[2]!.trim();
        if (!serverId || !toolName) return null;
        return { serverId, toolName };
    }

    // 标准格式：mcp:<sid>:<name>（name 不含冒号、不是 * —— 后者是批量语法）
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

/**
 * ensure 一个 MCP identifier 并返回可直接使用的绑定。
 *
 * 支持三种形态（与 `$libs/blueprint/capability/local/ensure.ts` 的
 * `isMcpIdentifier` / `extractServerId` 完全一致）：
 *
 * 1. **单工具 · 完整**  `mcp::<sid>::<name>`
 *    → 走完整就绪流程，返回该工具的 `McpToolBinding`。
 *
 * 2. **单工具 · 标准**  `mcp:<sid>:<name>`
 *    → 同上；`local/ensure.ts` 的日常写法。
 *
 * 3. **server 批量**  `mcp:<sid>:*`
 *    语义："确保 serverId 就绪（配置 → 启用 → 依赖安装）"。
 *    - 走**标准启用/禁用路径** `ensureMcpServer(serverId)`；
 *      该路径内部完成"catalog 构建 / 启用 / 安装 / 写入 ConfigService"，
 *      `setMcpServer` 亦会触发 `bootMcpTools`（fire-and-forget）让下游
 *      `tooldb` 自动感知变更——本函数**不**旁路修改 tooldb，避免与
 *      标准接口冲突。
 *    - **返回 null**：无法也不应返回单个 `McpToolBinding`；
 *      调用方（如 `local/ensure.ts` 的 bulk 分支）随后自行
 *      `discoverTools(serverId)` 拿工具清单。
 *
 * 不支持的形态（返回 null，不抛错）：
 *   `mcp:<name>`    简写，无法反推 serverId；
 *   `mcpq:*:*`      批量正则（loader 侧已拦截）。
 *
 * 单工具流程：
 *   1. 解析 identifier；
 *   2. `ensureMcpServer`：配置 + 依赖就绪；
 *   3. `discoverTools`：拿当前工具清单；
 *   4. 从清单中查找指定 tool；
 *      - 命中 → 构造 binding 返回；
 *      - 未命中 → 返回 null（与既有"未命中返回 null"语义一致，上层按
 *        失败 / 无工具处理，不抛异常打断批量 ensure）。
 */
export async function ensureMcpToolByIdentifier(
    identifier: string,
    options: McpEnsureOptions = {},
): Promise<McpToolBinding | null> {
    const trimmed = identifier.trim();
    if (!trimmed) return null;

    // ── bulk：mcp:<sid>:* —— 确保 server 就绪 ────────────────
    //
    // 调用方期望："先把这个 server 配好 / 装好 / 启起来"。
    // 走标准启用路径 `ensureMcpServer(serverId)`：catalog 构建 /
    // 权限申请 / 安装 / 写入 ConfigService / 触发 pool+tooldb 的下游
    // 同步，全部由标准接口统一处理 —— 本函数**不**在此走捷径。
    const bulk = /^mcp:([^:*]+):\*$/.exec(trimmed);
    if (bulk) {
        const serverId = bulk[1]!.trim();
        if (!serverId) return null;
        await ensureMcpServer(serverId, options);
        return null;
    }

    // ── 单工具：mcp::<sid>::<name> 或 mcp:<sid>:<name> ────────
    const parsed = parseMcpIdentifier(trimmed);
    if (!parsed) return null;

    const { serverId, toolName } = parsed;
    await ensureMcpServer(serverId, options);

    const descriptors = await mcpRoute.discoverTools(serverId);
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

/**
 * 构造符合 ToolMeta 约定的 llmName。
 *
 * 目标：`[a-zA-Z0-9_-]`，长度 ≤ 64。MCP toolName 正常应已合法；
 * 非法字符一律替换为 `_`，超长截断。冲突概率极低（同一 MCP server
 * 内 toolName 应唯一），可以接受。
 */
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

/**
 * ensure 一个 server 就绪（已配置 + 已启用 + 依赖就绪）。
 *
 * 覆盖场景：
 *   1. 配置存在且 enabled !== false：幂等 upsert（保证 pool 中有配置，
 *      便于 discoverTools 立即使用；不影响任何用户可见状态）。
 *   2. 配置存在但 enabled === false：申请 config → 启用 → 写入配置。
 *   3. 配置不存在：从 catalog 构建：
 *      - web：申请 config → （如需）拿 token → 写配置；
 *      - local：申请 config → 安装依赖 → 写配置；
 *      → best-effort 同步到 tooldb（不阻塞本次 ensure 成功性）。
 *
 * 幂等：重复调用无副作用（先查配置再决定动作；`upsertServer` 天然幂等）。
 */
export async function ensureMcpServer(
    serverId: string,
    options: McpEnsureOptions = {},
): Promise<void> {
    const { configService } = await import("$libs/store/index.js");
    const existing = configService().getMcpServer(serverId);

    // ── 场景 1 & 2：配置已存在 ─────────────────────────────
    if (existing) {
        if (existing.enabled !== false) {
            // 已启用（或未明确禁用）；幂等 upsert，保证 pool 中有配置。
            // 不加任何权限提示：不改变任何用户可见状态，仅同步到运行时。
            await mcpRoute.upsertServer({ ...existing, enabled: true });
            return;
        }
        // 已禁用 → config 权限 → 启用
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
        // 显式 upsert：`setMcpServer` 内部的 `bootMcpTools` 是 fire-and-forget，
        // 而 `discoverTools` 依赖 pool 中已存在配置；此处同步保证。
        await mcpRoute.upsertServer(enabled);
        return;
    }

    // ── 场景 3：配置不存在 → 走 catalog ────────────────────
    const entry = getCatalogEntry(serverId);
    if (!entry) {
        throw new Error(
            `[MCP-Ensure] 未知的 MCP server: "${serverId}"。` +
            `它不在当前配置中，也不在 catalog 内建池中；` +
            `请先在配置里手动添加，或在 catalog/local.ts / catalog/web.ts 中登记。`,
        );
    }

    const cfg = isCatalogWeb(entry)
        ? await buildWebConfig(entry)
        : await buildLocalConfig(entry);

    configService().setMcpServer(cfg);
    // 同上：保证 pool 中立即有配置，discoverTools 才能成功。
    await mcpRoute.upsertServer(cfg);

    // best-effort 同步到 tooldb：本次会话的 search / 推荐即可立即命中；
    // 失败不影响 ensure 的最终效果（下次 ensure 或应用启动期会再同步）。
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

// ── web 配置 ────────────────────────────────────────────────

async function buildWebConfig(
    entry: CatalogWebServer,
): Promise<McpServerConfig> {
    // web 只涉及"写配置 + tokenStore 读写"，按 config 权限。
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

    const headers: Record<string, string> = {
        ...(entry.transport.headers ?? {}),
    };

    if (entry.auth) {
        if (entry.auth.kind === "apiKey") {
            const token = await resolveApiKey(entry.id, entry.auth);
            headers[entry.auth.headerName] =
                `${entry.auth.headerPrefix ?? ""}${token}`;
        } else {
            // OAuth 授权 UI 尚未实现；显式抛错，避免"配置了但没有 token"的静默失败。
            throw new Error(
                `[MCP-Ensure] OAuth 授权尚未实现: ${entry.id}（授权入口: ${entry.auth.acquireUrl}）`,
            );
        }
    }

    return {
        id: entry.id,
        name: entry.name,
        enabled: true,
        transport: {
            type: entry.transport.type,
            url: entry.transport.url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
        },
    };
}

async function resolveApiKey(
    catalogId: string,
    auth: CatalogWebApiKeyAuth,
): Promise<string> {
    const key = storageKeyFor(catalogId);
    const existing = tokenStore().get(key);

    if (typeof existing === "string" && existing.length > 0) {
        if (existing === FORBIDDEN_SECRET) {
            throw new Error(
                `[MCP-Ensure] API Key 已被标记为禁止自动获取（##forbidden##）: ${catalogId}`,
            );
        }
        return existing;
    }

    const result = await askSecret({
        title: `填写 API Key：${catalogId}`,
        description: auth.description,
        purpose: `用于访问 ${auth.acquireUrl} 提供的 MCP 服务。`,
        acquireUrl: auth.acquireUrl,
        placeholder: auth.placeholder,
    });

    if (result.status === "rejected") {
        // 本次放弃：不写任何东西，下次 ensure 仍会重新询问。
        throw new Error(
            `[MCP-Ensure] 用户拒绝填写 API Key: ${catalogId}`,
        );
    }
    if (result.status === "forbidden") {
        // 用户明确"永不再问"：写入 ##forbidden## 标记，后续 ensure 直接失败。
        tokenStore().setAtKey(key, FORBIDDEN_SECRET);
        throw new Error(
            `[MCP-Ensure] 用户禁止自动获取 API Key: ${catalogId}`,
        );
    }
    const trimmed = result.value.trim();
    if (!trimmed) {
        throw new Error(
            `[MCP-Ensure] 用户提交的 API Key 为空: ${catalogId}`,
        );
    }
    tokenStore().setAtKey(key, trimmed);
    return trimmed;
}

// ── local 配置 ──────────────────────────────────────────────

async function buildLocalConfig(
    entry: CatalogLocalServer,
): Promise<McpServerConfig> {
    const installTarget = entry.install.via === "package"
        ? `package "${entry.install.packageId}"`
        : `toolspec "${entry.install.toolspecId}"`;
    // 按用户明确要求：安装/执行属于"MCP 配置层替用户配好"，不叠加 code 权限。
    // 真正执行的权限边界由 coderuntime / packages 自己的用户设置把关。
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

    const command = entry.install.via === "package"
        ? await ensurePackageInstalled(entry.install.packageId)
        : await ensureToolspecInstalled(entry.install.toolspecId);

    const args = entry.argvTemplate ?? [];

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

/** 通过 `$libs/packages` 安装并获得主可执行文件绝对路径。 */
async function ensurePackageInstalled(packageId: string): Promise<string> {
    const { packagesEnsure } = await import("$libs/packages/index.js");
    const status = await packagesEnsure(packageId);
    if (status.status !== "ready" || !status.executablePath) {
        const detail =
            status.status === "failed" ? status.error : status.status;
        throw new Error(
            `[MCP-Ensure] 包安装失败: ${packageId}: ${detail}`,
        );
    }
    return status.executablePath;
}

/**
 * 通过 `codeRuntimeManager.ensureEngine` 安装并获得主可执行文件绝对路径。
 *
 * **边界说明**：
 *   - 本函数**不**修改 `codeRuntime.engines[id].enabled`；那是代码运行时 UI 的
 *     用户意图。若该工具在代码运行时里从未启用（因而 Pipeline 跳过安装），
 *     这里会收到非 ready 的 status，并给出为用户可操作的解释——
 *     用户手动启用后即可 ensure 成功。
 *   - 本函数**不**调用 `assertReady`：后者会再次校验 enabled，并且会触发
 *     系统运行时兜底自愈；在 MCP 场景里我们不需要这两层语义。
 */
async function ensureToolspecInstalled(toolspecId: string): Promise<string> {
    const { codeRuntimeManager } = await import(
        "$libs/coderuntime/manager/index.js"
    );

    const status = await codeRuntimeManager.ensureEngine(toolspecId);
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

/**
 * 权限检查封装。
 *
 * 权限层不可用时按**拒绝**处理——宁可无法自动配置，也不静默放行。
 * 本文件仅用 `"config"`；保留其它枚举是为了未来扩展（如未来新增的
 * "自动写入项目目录外配置"路径需要 `all`）。
 */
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
 * 触发一次 discoverTools + replaceMcpServerTools，让 tooldb 立即感知
 * 新 server 的工具。失败由调用方 catch（warn），不影响 ensure 成功性。
 *
 * `configService().setMcpServer` 也会触发 `bootMcpTools`（全量 init 路径）
 * 同步一次——两次调用都是幂等的，不会重复连接。
 */
async function syncToToolDB(serverId: string): Promise<void> {
    const { globalToolDB } = await import("$libs/tooldb/globaltooldb.js");
    const descriptors = await mcpRoute.discoverTools(serverId);
    await globalToolDB.replaceMcpServerTools(serverId, descriptors);
}
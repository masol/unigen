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
//   - **不**直接修改 `codeRuntime.engines[id].enabled`；但请注意：
//     **间接**路径（`appLife.packages.ensureWithSpec` → `coderuntime.ensureEngineReadyOrThrow`）
//     会在用户授权后**永久**写入 `enabled = true`——这是**预期行为**，
//     因为用户装了 MCP 的本地 server 就必然需要对应运行时。toolspec 路径
//     （`ensureToolspecInstalled`）依赖用户**已启用**该运行时；未启用时
//     会返回 `not_ready` 并给出可操作提示，而非越权修改 enabled。
//   - **不**直接操作 tooldb：tooldb 的持久化是下游的、非阻塞的（best-effort），
//     失败不影响本次 ensure 的成功性。
//   - **不发**任何 UI 通知：`packages` 自身的 task-progress 通道（id =
//     `packages:<spec.id>`）会推送进度；MCP 的状态广播由连接池通过
//     `mcp-service` / `mcp-process` 负责。本文件只做"配置 → 安装 → 就绪"
//     的编排。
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

import { TOKEN_KEY_PREFIX, tokenStore } from "$libs/store/tokenstore.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import { FORBIDDEN_SECRET, askSecret } from "$libs/utils/ui/ask-secret.js";
import type { McpServerConfig } from "$types/shared/mcp.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";
import {
    isCatalogWeb,
    type CatalogLocalInstall,
    type CatalogLocalServer,
    type CatalogWebApiKeyAuth,
    type CatalogWebServer,
} from "./catalog/index.js";
import { getCatalogEntry } from "./catalog/store.js";
import type {
    McpEnsureOptions,
    McpToolBinding,
    McpToolDescriptor,
} from "./type.js";


function storageKeyFor(catalogId: string): string {
    return `${TOKEN_KEY_PREFIX}mcp:catalog:${catalogId}`;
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

    // ── bulk：mcp:<sid>:* ──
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

    const descriptors = await appLife.mcpRoute.discoverTools(serverId);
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
 *      **若 tooldb 中该 server 无元数据（此前连接失败 / 首次启动），
 *      补充一次 best-effort sync**——避免"配置在、pool 在、tooldb 不在"
 *      导致的检索 / 推荐命中缺失。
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
            await appLife.mcpRoute.upsertServer({ ...existing, enabled: true });

            // ── 补 tooldb 元数据 ──
            //
            // 场景：`configService().setMcpServer` 只做内存写入 + fire-and-forget
            // 的 `bootMcpTools`；它如果失败（连接超时 / tooldb 抖动），
            // 该 server 就永久缺 tooldb 记录，检索 / 推荐从此不命中——
            // 直到用户手动触发配置变更。ensure 是"用户明确要用这个 server"的
            // 强信号，正好补一次。
            //
            // best-effort：失败只 warn，不影响 ensure 的成功语义
            // （tooldb 只是下游缓存，配置本身已就绪）。
            try {
                const states = await appLife.globalToolDB.listMcpServerStates();
                if (!states.has(serverId)) {
                    await syncToToolDB(serverId);
                }
            } catch (e) {
                Logger.warn(
                    `[MCP-Ensure] 补 tooldb 元数据失败（忽略）: ${serverId}: ${getErrorMessage(e)}`,
                );
            }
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
        await appLife.mcpRoute.upsertServer(enabled);
        return;
    }

    // ── 场景 3：配置不存在 → 走 catalog ────────────────────
    // catalog 已迁移到 searchsrv：从 LanceDB 按 id 读取完整 CatalogEntry。
    //
    // 说明：`getCatalogEntry` 返回 undefined 有三种可能：
    //   1. catalog 里没这个 id（拼错 / 未登记）；
    //   2. catalog 里有，但 `platforms` 不包含当前平台（loader 已过滤）；
    //   3. catalog 文件缺失 / JSON 损坏（loader 已 warn，但 searchsrv
    //      里查不到）。
    // 错误信息把三种可能都提一句，避免用户反复检查权限 / 网络。
    const entry = await getCatalogEntry(serverId);
    if (!entry) {
        throw new Error(
            `[MCP-Ensure] 未知的 MCP server: "${serverId}"。` +
            `可能原因：` +
            `① 该 id 未在 catalog 中登记（检查 JSON 文件 id 拼写）；` +
            `② 当前平台（${process.platform}）不在该条目的 platforms 白名单内；` +
            `③ catalog JSON 存在校验错误（启动日志有 warn 可查）。` +
            `也可以先在配置里手动添加该 server。`,
        );
    }

    const cfg = isCatalogWeb(entry)
        ? await buildWebConfig(entry)
        : await buildLocalConfig(entry);

    configService().setMcpServer(cfg);
    // 同上：保证 pool 中立即有配置，discoverTools 才能成功。
    await appLife.mcpRoute.upsertServer(cfg);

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

/**
 * 构建 local server 配置。
 *
 * 注意：本函数**不**主动发 UI 通知——`appLife.packages.ensure*` 内部的
 * task-progress（id = `packages:<spec.id>`）会自动推进度到渲染侧；MCP
 * 的连接状态由 `McpConnectionPool` 通过 `mcp-service` 广播。职责单一，
 * 避免同一事件被两套机制重复推送。
 */
async function buildLocalConfig(
    entry: CatalogLocalServer,
): Promise<McpServerConfig> {
    const installTarget = describeInstallTarget(entry.install);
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

    const command = await resolveLocalCommand(entry);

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

/**
 * 把 `CatalogLocalInstall` 描述成一段可读文本，用于权限窗 reason。
 * 三种形态各有侧重：
 *   - package   ：显示外部 PackageSpec id（用户可能手写过它的 JSON）；
 *   - toolspec  ：显示归档工具 id（用户熟悉 codeRuntime 界面）；
 *   - manager   ：直接显示 `<manager> install <package>`（用户最直观）。
 */
function describeInstallTarget(install: CatalogLocalInstall): string {
    switch (install.via) {
        case "package":
            return `package "${install.packageId}"`;
        case "toolspec":
            return `toolspec "${install.toolspecId}"`;
        case "manager":
            return `${install.manager} 包 "${install.package}"` +
                `（入口 ${install.executable}）`;
    }
}

/**
 * 按 install.via 分派到三个具体安装器，返回主可执行文件绝对路径。
 *
 * - `via: "package"`   → `appLife.packages.ensure(packageId)`；
 * - `via: "toolspec"`  → `coderuntime.ensureEngine(toolspecId)`；
 * - `via: "manager"`   → `appLife.packages.ensureWithSpec(inlineSpec)`
 *                        （catalog 是唯一真源，不落盘 PackageSpec 文件）。
 *
 * **为什么传 `entry.install` 而不是 `entry`**：
 *   `switch (entry.install.via)` 只把 `entry.install` 收窄为对应的联合
 *   成员，`entry` 本身的类型仍是 `CatalogLocalServer`（它**不是**按
 *   `install.via` 判别的联合，`argvTemplate / env / cwd` 等共同字段不
 *   重复书写）。若把 `entry` 传给需要 `install: { via: "manager"; ... }`
 *   的函数，TS 会报 2345（assignability 失败）。
 *
 *   因此：把**收窄后的** `entry.install` 传给 `ensureInlineManagedPackage`；
 *   函数内部若需要 `id` / `name` / `description`，从参数 `entry` 取
 *   ——但**不要**依赖 `entry.install`，因为它已经作为独立参数传入，
 *   且其类型比 `entry.install` 更窄。
 */
async function resolveLocalCommand(
    entry: CatalogLocalServer,
): Promise<string> {
    const { install } = entry;
    switch (install.via) {
        case "package":
            return ensurePackageInstalled(install.packageId);
        case "toolspec":
            return ensureToolspecInstalled(install.toolspecId);
        case "manager":
            return ensureInlineManagedPackage(entry, install);
    }
}

/** 通过 `appLife.packages` 安装（引用式 PackageSpec）并获得主可执行文件绝对路径。 */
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

/**
 * **内联 manager 安装**：catalog entry → PackageSpec → `appLife.packages.ensureWithSpec`。
 *
 * 参数拆分（**这是修复 2345 的关键**）：
 *   - `entry`   ：`CatalogLocalServer`，仅用于 `id` / `name` / `description`
 *                 等共同字段（**不**读 `entry.install`）；
 *   - `install` ：`Extract<CatalogLocalInstall, { via: "manager" }>`，
 *                 已由 `switch (install.via)` 收窄，TS 能正确识别
 *                 `manager / package / executable` 三字段存在。
 *
 *   **为什么拆成两个参数而非在函数体里再 narrow**：
 *     若签名是 `(entry: CatalogLocalServer)`，函数体内 `if (entry.install.via
 *     !== "manager") return ...` 也能收窄——但那会引入"不可能发生的死分支"
 *     （调用方已经 switch 过），逻辑上矛盾；把收窄结果作为参数传入更清晰，
 *     且**类型安全由调用方保证**（switch 穷尽 + 每 case 传对应窄类型）。
 *
 * 关键点：
 *   - **不落盘**任何 `<userData>/packages/*.json`；catalog entry 是唯一真源；
 *   - `PackageSpec.id` 直接用 catalogId——这样"同一个 catalog entry"在
 *     `PackageManager.#locks` / `#statusCache` 里天然共享同一 key，
 *     与 `via: "package"` 引用式 spec 的缓存不冲突；
 *   - `timeoutMs: 0`：MCP stdio server 是常驻进程，被 `StdioMCPTransport`
 *     管理生命周期，不应被超时误杀；
 *   - `argvTemplate` 不在这里设置：启动参数由 `entry.argvTemplate` 通过
 *     `transport.args` 传入（`PackageManager.exec` 的 argvTemplate 是
 *     「包自身怎么被 exec 执行」的模板，与本场景语义无关）。
 *
 * 进度通知：由 `appLife.packages` 内部的 task-progress（id =
 * `packages:<spec.id>`）自动推送——本函数**不**需要额外转发。
 */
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

/**
 * 通过 `appLife.coderuntime.ensureEngine` 安装并获得主可执行文件绝对路径。
 *
 * **边界说明**：
 *   本函数**有意不**修改 `codeRuntime.engines[id].enabled`；`ensureEngine`
 *   内部 `Pipeline.run` 首行会检查 `enabled`，因此：
 *     - 用户已启用 → 走完整安装流水线 → 返回 ready；
 *     - 用户未启用 → 立即返回 `not_ready` → 本函数抛可读错误，提示用户
 *       手动到「代码运行时」界面启用。
 *
 *   这是**有意设计**：catalog 只负责"MCP 配置层"，是否允许该工具在
 *   AI 侧被直接调用（enabled）属于用户对 codeRuntime 的显式意图，不应由
 *   MCP ensure 静默改写。（对比：`via: "package"` / `via: "manager"` 场景
 *   走 `coderuntime.ensureEngineReadyOrThrow`，那条路径**会**弹权限、**会**
 *   写 enabled——但那是**用户明确表示"我要装包"MCP 才触发的**，且
 *   权限窗字体清晰"永久启用"。这条差异是产品要求，不是不一致。）
 */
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

/**
 * 权限检查封装。
 *
 * 权限层不可用时按**拒绝**处理——宁可无法自动配置，也不静默放行。
 * 本文件仅用 `"config"`；保留其它枚举是为了未来扩展。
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
    const descriptors = await appLife.mcpRoute.discoverTools(serverId);
    await appLife.globalToolDB.replaceMcpServerTools(serverId, descriptors);
}
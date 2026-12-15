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
// ── 自愈（诉求 3）（略，见原注释）
//
// ── local + http/sse 支持 ✨ 本次改动 ────────────────────────
//
//   原实现把 `CatalogLocalServer` 一律转成 `transport: { type: "stdio" }`。
//   现在按 `entry.transport?.type` 分流：
//     - 缺省 → stdio（旧行为不变）；
//     - "http" / "sse" → 走 `buildLocalWithHttpTransport`：
//         1. 安装依赖（`resolveLocalCommand`，与 stdio 完全相同）；
//         2. 若声明了 `transport.auth`，先走 `resolveApiKey` 完成凭证收集
//            （tokenStore 命中直接复用；否则 `askSecret` 弹窗）；
//         3. 用 `<execPath> + ' ' + argvTemplate.join(' ')` 构造
//            `prerequisiteCommand`；
//         4. 结果 transport：
//              { type, url, headers, env?, cwd?, prerequisiteCommand }；
//   前置进程由 `PrerequisitePool` 在首次连接时启动，`connection.ts` 已经
//   支持通过 `prerequisiteCommand` 触发 spawn + 就绪等待，本文件不需要
//   再做改动。
//
//   凭证优先级（与 web 完全一致）：
//     - `tokenStore` 已有 → 直接用（若为 `##forbidden##` → 抛错）；
//     - 无 → `askSecret`，三态（accepted / rejected / forbidden）处理
//       与 web 一致；结果写回 tokenStore。
//
//   最终 headers 合并顺序（后者覆盖前者）：
//     1. `entry.transport.headers`（静态头）；
//     2. `auth.headerName: prefix + token`（若 auth 为 apiKey）。
//   `auth.kind === "oauth"` 当前与 web 策略一致：抛 "尚未实现"。
//   （将来接 OAuth 时两端同时接，避免只改一半。） 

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
import {
    isCatalogLocalHttp,
    type CatalogLocalHttpTransport
} from "./catalog/types.js";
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
        return null;
    }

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

    Logger.debug(
        `[MCP-Ensure] 入口快照 serverId="${serverId}" reason="${options.reason ?? "-"}": ` +
        `configService.getMcpServer=${existing ? "hit" : "miss"}, ` +
        `enabled=${existing ? existing.enabled !== false : "n/a"}`,
    );

    // ── 场景 1 & 2：配置已存在 ─────────────────────────────
    if (existing) {
        if (existing.enabled !== false) {
            await selfHealLocalPackage(serverId, options);
            await appLife.mcpRoute.upsertServer({ ...existing, enabled: true });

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
        ? await buildWebConfig(entry)
        : await buildLocalConfig(entry);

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

// ── 自愈：本地包联动检查 ───────────────────────────────────
//
// 与 transport 模式无关：安装缺失 → 装；装好后，一旦用户触发 ensure，
// 无论是 stdio 还是 http/sse，都依赖 `resolveInstallFreshness` 检查
// `install` 状态。因此这里不需要按 `entry.transport` 分支。

async function selfHealLocalPackage(
    serverId: string,
    options: McpEnsureOptions,
): Promise<void> {
    const { configService } = await import("$libs/store/index.js");
    const cfg = configService().getMcpServer(serverId);
    if (!cfg) return;
    // 前置进程 + http/sse 与 stdio 都属于"依赖本地安装"的场景；
    // 远端 http/sse 无本地依赖，无需自愈。
    const localish =
        cfg.transport.type === "stdio" ||
        !!cfg.transport.prerequisiteCommand?.trim();
    if (!localish) return;

    const entry = await getCatalogEntry(serverId);
    if (!entry || isCatalogWeb(entry)) return;
    const local = entry as CatalogLocalServer;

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

        // 只重装依赖；**不**重新弹凭证——凭证在首次 ensure 时已落库；
        // 若用户手动清了 tokenStore，下一次 **配置重建**（配置丢失）才会
        // 触发弹窗；这是有意为之，避免每次启动都弹。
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
    const { install } = entry;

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

// ── web 配置 ────────────────────────────────────────────────

async function buildWebConfig(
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

    const headers: Record<string, string> = {
        ...(entry.transport.headers ?? {}),
    };

    if (entry.auth) {
        if (entry.auth.kind === "apiKey") {
            const token = await resolveApiKey(entry.id, entry.auth);
            headers[entry.auth.headerName] =
                `${entry.auth.headerPrefix ?? ""}${token}`;
        } else {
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

/**
 * 解析 API Key（**web / local-http 共用**）。
 *
 * 与旧实现相比，**唯一**变化：错误信息里的 `catalogId` 后缀不变，
 * 但 `auth.acquireUrl` 已在 `askSecret` 中提供；不引入新行为。
 */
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
        throw new Error(
            `[MCP-Ensure] 用户拒绝填写 API Key: ${catalogId}`,
        );
    }
    if (result.status === "forbidden") {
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
    const installTarget = describeInstallTarget(entry.install);

    // ✨ 分流：http/sse 前置进程模式走独立 helper，
    //    stdio 保持原有流程（安装 → 组装 stdio transport）。
    //
    //    权限提示文案在两种模式下**分开**：
    //      - stdio：安装 + 以 stdio 暴露；
    //      - http/sse：安装 + **启动**（并暴露 url）。
    //    分开文案是为了让用户看到明确的"暴露 URL"提示——避免
    //    "我只是想用本地 CLI，怎么给我开了个端口"的认知落差。
    if (isCatalogLocalHttp(entry)) {
        return buildLocalWithHttpTransport(entry, entry.transport, installTarget);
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
 * ✨ 本地 server 的"前置进程 + http/sse"构建路径。
 *
 * 步骤：
 *   1. 申请 config 权限（提示文案强调"会启动本地服务 + 暴露 url"）；
 *   2. **先安装再收集凭证**——安装是必要条件（探到 executablePath 才能
 *      拼 prerequisiteCommand）；如果安装失败则凭证收集也无意义。
 *      但**凭证弹窗触发的优先**对齐用户直觉：
 *      用户可能刚被引导到 acquireUrl，先弹窗拿 key 再等安装，
 *      这里选择"先安装"是因为**避免用户在长期挂起的弹窗中迷失**，
 *      安装通常是 UI task-progress 可以观察到的；
 *      ——若你希望反序，仅调换两个 await 的顺序即可。
 *   3. 组装 `prerequisiteCommand = <execPath> + ' ' + argv.join(' ')`；
 *   4. 组装 `headers`：静态头 → auth 注入；
 *   5. 返回 `transport.type` = http/sse 的 `McpServerConfig`。
 *
 * 关于 argvTemplate 的用途：
 *   - **stdio 模式**：作为 `args`（由 `spawn(cmd, args)` 处理，有 shell 语义
 *     与参数边界）；
 *   - **http/sse 模式**：argvTemplate 会被 `shell: true` 拼成字符串，
 *     交给 `launchPrerequisite`——**这正是现有实现**，不做替换；
 *   - 若某天需要"参数边界严格"，可以改为 `prerequisiteCommand` +
 *     `prerequisiteArgs` 的结构，但那需要同步改 `McpServerConfig`，
 *     不在本次改动范围内。
 */
async function buildLocalWithHttpTransport(
    entry: CatalogLocalServer,
    transport: CatalogLocalHttpTransport,
    installTarget: string,
): Promise<McpServerConfig> {
    const ok = await requirePermission(
        "config",
        `安装并启用本地 MCP 服务器「${entry.name}」(${entry.id})。\n` +
        `安装目标: ${installTarget}。\n` +
        `启动方式: 作为本地进程启动，并暴露 ${transport.type.toUpperCase()} ` +
        `接口 ${transport.url}。`,
        { title: "安装本地 MCP 服务器" },
    );
    if (!ok) {
        throw new Error(
            `[MCP-Ensure] 用户拒绝安装本地 MCP 服务器: ${entry.id}`,
        );
    }

    // 1. 安装依赖。
    const executablePath = await resolveLocalCommand(entry);

    // 2. 收集凭证（如果声明了 auth）。
    const headers: Record<string, string> = {
        ...(transport.headers ?? {}),
    };
    if (transport.auth) {
        if (transport.auth.kind === "apiKey") {
            const token = await resolveApiKey(entry.id, transport.auth);
            headers[transport.auth.headerName] =
                `${transport.auth.headerPrefix ?? ""}${token}`;
        } else {
            throw new Error(
                `[MCP-Ensure] OAuth 授权尚未实现: ${entry.id}（授权入口: ${transport.auth.acquireUrl}）`,
            );
        }
    }

    // 3. 组装前置命令。
    //
    // 注意：`shell: true` 已在 `launchPrerequisite` 内部打开，因此
    // `prerequisiteCommand` 是**整条 shell 命令**（可包含引号 / 参数）；
    // 调用方提供的 `argvTemplate` 元素**原样拼接**，不做额外转义——
    // 这是现有 promise("保真：由 catalog 作者控制") 的一部分。
    // 若某个参数本身可能包含空格，请在 catalog 中**自行**加引号。
    const argv = entry.argvTemplate ?? [];
    const prerequisiteCommand =
        argv.length > 0
            ? `${executablePath} ${argv.join(" ")}`
            : executablePath;

    // 4. 组装 transport。
    //
    // `env` / `cwd` 会同时作用于前置进程与连接（`McpServerConfig`
    // 的既有约定：`env` 走 `PrerequisitePool` 的 spawn 与连接头的
    // 共用来源；`cwd` 仅前置进程有效）。
    //
    // 注意 `type` 是 `string`（"http"/"sse"），因为我们只在此处
    // 处理 `CatalogLocalHttpTransport`（`type` 已被 schema 收窄）。
    return {
        id: entry.id,
        name: entry.name,
        enabled: true,
        transport: {
            type: transport.type,
            url: transport.url,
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

async function syncToToolDB(serverId: string): Promise<void> {
    const descriptors = await appLife.mcpRoute.discoverTools(serverId);
    await appLife.globalToolDB.replaceMcpServerTools(serverId, descriptors);
}
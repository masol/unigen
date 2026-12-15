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
// ── 自愈（诉求 3）────────────────────────────────────────────
//
//   **本次新增**：`ensureMcpServer` 在"配置已存在且启用"分支上，
//   主动核对 `appLife.packages` 的安装状态；若发现包已丢失（用户
//   手动清理 / 环境变化），**自动重新走 catalog 安装路径**，完成对
//   "包被删了但 MCP 配置残留"的联动自愈。
//
//   为什么不放在 `#connectEntry` 里：
//     - 连接池职责是"连接管理"，无 catalog / 权限 / 授权上下文；
//     - 把 catalog 逻辑塞进连接池会让 `connection.ts` 静态依赖
//       `ensure.ts` → 新的层间耦合；
//     - 触发点放在"用户主动 ensure"上更符合预期：不出声，
//       只在用户**表达使用意图**时自愈一次。
//
//   "主动 ensure"的典型来源：
//     - `ensureMcpToolByIdentifier`（matchTool / 首次调 tool）；
//     - `local/ensure.ts` 的 bulk 分支（`mcp:<sid>:*`）；
//     - 应用启动期对 catalog 条目的预热（可选）。
//
// identifier 格式（**三种形态**，与 `$libs/blueprint/capability/local/ensure.ts`
// 的 `isMcpIdentifier` / `extractServerId` 完全一致）：
//
//   1. 单工具 · 完整   `mcp::<sid>::<name>`
//   2. 单工具 · 标准   `mcp:<sid>:<name>`
//   3. server 批量     `mcp:<sid>:*`
//
// 不支持的形态（`mcp:<name>` 简写 / `mcpq:*:*` 批量正则）一律返回 null。
//
// 权限策略（严格偏序 default < config < code < all）：
//   本文件所有"改变 unigen 状态"的动作统一走 `config` 权限。
//
// 凭证策略：
//   - 唯一真源是 `tokenStore`；
//   - storage key 由 catalog id 派生（`key:v1:mcp:catalog:<id>`）；
//   - `##forbidden##` 表示"用户永久禁止自动获取"；
//   - 用户"拒绝"仅本次放弃。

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
 * 目标：`[a-zA-Z0-9_-]`，长度 ≤ 64。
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

export async function ensureMcpServer(
    serverId: string,
    options: McpEnsureOptions = {},
): Promise<void> {
    const { configService } = await import("$libs/store/index.js");
    const existing = configService().getMcpServer(serverId);

    // ── 诊断：把"ensure 入口看到的状态"一次性打全 ──
    //
    // 排查"catalog 里明明有但 ensure 报未知 server"时，需要区分：
    //   1. configService 里已有该 server（无论启用与否）；
    //   2. catalog（LanceDB 或 data 目录）里能否查到该 server；
    //   3. 连接池 #configs 里是否已 init 过该 server（防止 config 与池错位）。
    //
    // 这三者**任一**不一致，都可能在后续 discoverTools 时报
    // `McpServerNotConfiguredError`，而错误信息却只提 catalog。
    // 因此进入关键分支前，先打一份现场快照。
    Logger.debug(
        `[MCP-Ensure] 入口快照 serverId="${serverId}" reason="${options.reason ?? "-"}": ` +
        `configService.getMcpServer=${existing ? "hit" : "miss"}, ` +
        `enabled=${existing ? existing.enabled !== false : "n/a"}`,
    );

    // ── 场景 1 & 2：配置已存在 ─────────────────────────────
    if (existing) {
        if (existing.enabled !== false) {
            // 已启用。**自愈**：先核对 packages 状态，再 upsert。
            //
            // 场景：用户手动删了包 / runtime 变动 / 换了机器迁移了
            // 配置，但包没跟着装。此时 tooldb 里配置仍生效，调用会
            // 一直报错。用户下次触发 ensureTool 时，这里静默补装。
            await selfHealLocalPackage(serverId, options);

            // 幂等 upsert：保证 pool 中有配置。
            await appLife.mcpRoute.upsertServer({ ...existing, enabled: true });

            // ── 补 tooldb 元数据 ──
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
        await appLife.mcpRoute.upsertServer(enabled);
        return;
    }

    // ── 场景 3：配置不存在 → 走 catalog ────────────────────
    const entry = await getCatalogEntry(serverId);

    if (!entry) {
        // ── 诊断日志：把 catalog 查询的所有相关信息一次性打出 ──
        //
        // 排查用户"JSON 明明存在但 ensure 报未知 server"的场景：
        // 需要区分是"LanceDB 没同步"还是"data 目录没扫到"还是"id 拼写"。
        // 这些信息都在 catalog/store.ts 里已经通过 debug/warn 打过；
        // 这里再补一条 ensure 侧看到的结果，方便对齐时间线。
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

    // best-effort 同步到 tooldb。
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

/**
 * 检查一个**已启用**的 local server 的安装依赖是否仍完好；
 * 若已丢失，尝试重新安装。
 *
 * **触发时机**：用户主动 ensure 时（不是连接失败时）。刻意不放在
 * `#connectEntry` 里，避免"用户临时关了服务 → 我们强行重装"。
 *
 * 逻辑：
 *   1. 拿配置——若配置不是 stdio（不是 local），直接返回；
 *   2. 拿 catalog entry——必须是 local & via "manager"|"package"|"toolspec"；
 *      web 或无 catalog 的（用户手动配置的 stdio）跳过；
 *   3. 检查 appLife.packages 或 coderuntime 的安装状态：
 *      - **ready** → 无需动作；
 *      - **failed / 未安装** → 走 catalog 的 ensure 安装路径对**同一个 id**
 *        重新装（幂等；`ensureWithSpec` 内部会 probe → install）；
 *      - 无记录（`state` 中查不到）→ 视为"未安装过"，也走 ensure。
 *   4. 失败**不**抛出（避免让用户看到 "确保 MCP 就绪" 失败但真实是
 *      用户其它配置错了）；只 warn。
 *
 *   **关键**：这里复用 `appLife.packages.ensureWithSpec`（对于
 *   `via: "manager"`）或 `appLife.packages.ensure(packageId)`（对于
 *   `via: "package"`）或 `coderuntime.ensureEngine`（对于
 *   `via: "toolspec"`）——它们已经是"安装 → 探测 → ready"三段式。
 *   **不重写安装逻辑**；只做一次"调用 + 容错"。
 */
async function selfHealLocalPackage(
    serverId: string,
    options: McpEnsureOptions,
): Promise<void> {
    const { configService } = await import("$libs/store/index.js");
    const cfg = configService().getMcpServer(serverId);
    if (!cfg || cfg.transport.type !== "stdio") return;

    const entry = await getCatalogEntry(serverId);
    if (!entry || isCatalogWeb(entry)) return;
    // 到此处 entry 必为 CatalogLocalServer。
    const local = entry as CatalogLocalServer;

    try {
        // 检查当前安装状态（只 probe，不 install）。
        const status = await resolveInstallFreshness(local);
        if (status === "fresh") return;
        if (status === "unknown") {
            // 没有 packages 记录 / 或 coderuntime 无该引擎 → 视为未安装；
            // 走标准安装路径。
            Logger.info(
                `[MCP-Ensure] ${serverId} 依赖未安装，自动重新安装（reason=${options.reason ?? "ensure"}）。`,
            );
        } else {
            // status === "stale"：已知安装已丢失（用户手删 / 环境变动）。
            Logger.warn(
                `[MCP-Ensure] ${serverId} 依赖缺失（入口 ${describeInstallTarget(local.install)}），自动重新安装。`,
            );
        }

        // 直接调用标准的"从 catalog 构建并安装"分支。
        // 走 `resolveLocalCommand` 而非 `buildLocalConfig`：
        // 后者会再次申请 config 权限；此处**已经拿到**配置，说明
        // 用户此前已授权过，无需二次权限窗。
        await resolveLocalCommand(local);
    } catch (e) {
        // 自愈失败不影响 ensure 成功性（配置仍然存在，只是暂时不可用）。
        Logger.warn(
            `[MCP-Ensure] ${serverId} 依赖自愈失败（忽略）: ${getErrorMessage(e)}`,
        );
    }
}

/**
 * 判断 local server 依赖的"新鲜度"。
 *
 * 返回值：
 *   - "fresh"  ：依赖已就绪（probe 命中），无需动作；
 *   - "stale"  ：依赖记录存在但产物缺失（需重装）；
 *   - "unknown"：无记录 / 无对应安装器（需重装）。
 *
 * **只做 probe 检查，不做 install**——安装由调用方按需执行。
 */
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

    // via: "toolspec"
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

    // **关键**：.ps1 的启动方式与 .cmd / .exe 不同。
    //
    // `.cmd` / `.exe` / `.sh` / 无后缀：直接作为 stdio.command 传给
    // StdioMCPTransport 的 child_process.spawn（shell: false）都能工作。
    //
    // `.ps1` 不行：Node.js 的 spawn 无法直接执行 PowerShell 脚本，
    // 必须通过 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`。
    //
    // 这里做**自动包装**：若检测到 command 以 `.ps1` 结尾，翻转成
    // powershell 包装。用户无需在 catalog 里写复杂模板。
    //
    // 注意：`argvTemplate` 中的参数保持原顺序；`-File <script>` 后
    // 追加的是用户参数。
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

/**
 * **内联 manager 安装**：catalog entry → PackageSpec → `ensureWithSpec`。
 *
 * 关键点：
 *   - **不落盘**任何 `<userData>/packages/*.json`；
 *   - `PackageSpec.id` 直接用 catalogId（同一个 catalog entry 天然共享
 *     同 key 锁 + 缓存）；
 *   - **`executableMap` 也传递**——这是本次改造的核心：让 packages
 *     层有机会按平台回退；
 *   - `timeoutMs: 0`：MCP stdio server 是常驻进程，不应被超时误杀。
 *
 * 进度通知：由 `appLife.packages` 内部的 task-progress（id =
 * `packages:<spec.id>`）自动推送。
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
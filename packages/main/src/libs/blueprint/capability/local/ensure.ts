// packages/main/src/libs/blueprint/capability/local/ensure.ts
//
// ─────────────────────────────────────────────────────────────
// PAC 工具解析的 MCP 兜底层
// ─────────────────────────────────────────────────────────────
//
// 背景：
//   PAC 的工具元数据真源是 tooldb（内存 registry + LanceDB）。tooldb 的
//   一个重要数据源是 MCP：`$libs/mcp-sync` 编排层会把 descriptors 通过
//   `replaceMcpServerTools` 写入 tooldb。
//
//   MCP 采用「延迟加载 + 首次部署」模型：一个工具首次被引用时，可能尚未
//   安装 / 尚未把元数据同步到 tooldb。此时直接走 `getToolMetas` 会命中
//   「工具不存在」，导致编译期 warning + toast，运行期跳过工具注入。
//
//   本模块提供一层 ensure-first 的兜底：
//     1. 先查既有检索路径（tooldb / GlobalSearchDB）；
//     2. 未命中且 identifier 明确是 MCP 形态时，才尝试 MCP ensure：
//          - 单工具：`mcpRoute.ensureTool(identifier)` 直接走安装/启用闭环；
//          - 批量：`ensureServer(serverId)` 先通过 `ensureTool("mcp:<sid>:*")`
//                  触发安装/启用，再 `discoverTools` + `replaceMcpServerTools`。
//     3. `ensure` 由 mcp 侧负责：
//        - 定位 / 安装 / 启用 server（走 catalog）；
//        - 申请权限（config / code 依场景）；
//        - 建立连接、discover tools；
//        - 返回**可直接消费的 ToolMeta**（meta.tool 必须是可重连包装器）。
//        local 侧直接使用返回值，**不回查 searchsrv**（刚安装/启用的工具
//        尚未同步到 searchsrv，下次会话自然命中）。
//
// 只有 MCP 形态才 ensure：
//   - 纯 builtin（`builtin::xxx`）、纯 llmName、纯 name 不触发 ensure；
//   - 批量语法（`mcp:<sid>:*`、`mcpq:<sid>:<re>`、`mcp:*:*`、`mcpq:*:<re>`）
//     由 `parseMcpBulkPattern` 在 loader 侧先行拦截，走
//     `resolveMcpServerToolRows` → `ensureServer`。
//
// ── identifier 格式对照（重要）─────────────────────────────────
//
//   **标准格式（推荐）**：`mcp:<serverId>:<name>`
//     - 三个冒号分段；与批量语法 `mcp:<serverId>:*` 同构，作者心智负担最低；
//     - 日常书写首选。
//
//   **全量/完整格式**：`mcp::<serverId>::<name>`
//     - 用 `::` 明确分隔 serverId 与 name（兼容旧格式）；
//     - 仅当 serverId 或 name 可能含 `:` 时使用（`:` 的单冒号分隔在此
//       场景下会有歧义）；其余场景不必使用。
//
//   **简洁形态**：`mcp:<name>`
//     - 仅当 name 全局唯一时可用；本层不做歧义消解，交给 mcp 侧；
//     - 反推 serverId 不可靠，因此 `ensureServer` 不会被它触发。
//
//   代码对以上三种形态**均支持**；选择哪种由作者按“日常=标准 / 边界=全量”
//   的直觉决定即可。
//
// 未来接入保持稳定：
//   - 本文件对外只暴露三个解析入口（`resolveToolMetas` / `resolveToolMeta` /
//     `resolveMcpServerToolRows`）与 `isMcpEnsureAvailable`；
//   - 所有对 mcp 的交互（ensureTool 的存在性探测、discoverTools + replace 的
//     server 级兜底）都收敛在本文件内部；
//   - 未来 mcp 接口变化（ensureTool 改名/加参/返回值变化，或 discoverTools
//     内部改为 auto-install），只需修改本文件 + mcp 相关代码；
//     `loader.ts` / `agent/tools.ts` 零改动。

import { type McpToolDescriptor } from "$libs/mcp/index.js";
import type { ToolRow } from "$libs/searchsrv/index.js";
import { GlobalSearchDB } from "$libs/searchsrv/index.js";
import { type ToolMeta } from "$libs/tooldb/index.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import { getErrorMessage } from "radashi";

/**
 * 解析调用参数。
 *
 * `signal` 目前不向下透传（`mcpRoute.discoverTools` 不接受 signal；
 * 未来 `ensureTool` 如支持可在此透传）；保留字段是为了接口稳定。
 */
export interface ResolveOptions {
    /**
     * 触发原因；仅供 mcp 侧日志 / 诊断使用，不参与行为决策。
     * 约定值："pac.loadExternalTools" / "pac.loadExtraToolIds" /
     *         "pac.materializeTools" / "pac.loadMcpServerToolsBulk"。
     */
    reason?: string;
    /** 调用方信号。当前不实际透传，保留作为未来扩展字段。 */
    signal?: AbortSignal;
}

/* ============================================================================
 * 内部：identifier 形态识别
 *
 * 为什么必须严格：
 *   - `builtin::xxx` 走 ensure 会误触发一次不必要的 MCP 连接（若 mcp 未来
 *     的 ensureTool 解析不出 builtin id，是无害的；但如果是 server 级 fallback
 *     推导，会因 extractServerId 返回 null 直接返回 null —— 同样是浪费一次
 *     探测）。严格识别可以彻底避免。
 *   - `mcp:<sid>:*` / `mcpq:<sid>:<re>` 是批量语法，已被 loader 侧
 *     `parseMcpBulkPattern` 拦截，不走单工具路径。
 * ========================================================================== */

/**
 * 判断 identifier 是否为 **单工具 MCP 形态**。
 *
 * 全路径标准 / 完整两种写法均支持：
 *
 *   **标准（推荐）**  `mcp:<sid>:<name>`
 *     - 三冒号分段，与 `mcp:<sid>:*` 批量语法同构；日常首选。
 *   **全量（兼容）**  `mcp::<sid>::<name>`
 *     - 用 `::` 明确分隔 serverId 与 name；仅当 sid / name 可能含 `:`
 *       时使用（罕见）；
 *   **简洁形态**      `mcp:<name>`
 *     - name 全局唯一时可用；无法反推 sid。
 *
 * 返回 false 的常见情形：
 *   - `builtin::xxx`        （纯 builtin）
 *   - `web_search`          （未前缀 llmName / 原始 name —— 形态不明，不 ensure）
 *   - `mcp:<sid>:*`         （批量语法，已被 parseMcpBulkPattern 拦截）
 *   - `mcpq:<sid>:<re>`     （批量语法）
 *   - `mcp::<sid>` / `mcp:<sid>:` （缺工具名，畸形）
 */
function isMcpIdentifier(identifier: string): boolean {
    const trimmed = identifier.trim();
    if (!trimmed) return false;

    // 全量：mcp::<sid>::<name>
    if (/^mcp::[^:]+::.+$/.test(trimmed)) return true;

    // 标准：mcp:<sid>:<name>（name 不含冒号且不是 * —— 后者是批量语法）
    if (/^mcp:[^:]+:[^:*]+$/.test(trimmed)) return true;

    // 简洁：mcp:<name>（name 不允许包含冒号，避免与批量语法混淆）
    if (/^mcp:[^:]+$/.test(trimmed)) return true;

    return false;
}

/**
 * 从 identifier 提取 serverId；无法提取返回 null。
 *
 * 支持：
 *   `mcp::<sid>::<name>` → sid（全量格式）
 *   `mcp:<sid>:<name>`   → sid（标准格式）
 *
 * 无法提取：
 *   `mcp:<name>`         → null（简洁形态，无法反推 sid；由 mcp.ensureTool
 *                          自身解析，或返回 null）
 *
 * 用途：mcp 尚未提供 `ensureTool` 时，作为 server 级兜底的反推依据。
 */
function extractServerId(identifier: string): string | null {
    const trimmed = identifier.trim();

    // 全量：mcp::<sid>::<name>
    const full = /^mcp::([^:]+)::.+$/.exec(trimmed);
    if (full) {
        const sid = full[1]?.trim();
        return sid && sid.length > 0 ? sid : null;
    }

    // 标准：mcp:<sid>:<name>（name 不是 *）
    const threePart = /^mcp:([^:]+):[^:*]+$/.exec(trimmed);
    if (threePart) {
        const sid = threePart[1]?.trim();
        return sid && sid.length > 0 ? sid : null;
    }

    return null;
}

/* ============================================================================
 * 内部：MCP ensure
 *
 * 路径 1：`mcpRoute.ensureTool`，直接使用返回值（现在与未来都可用）。
 * 路径 2：`mcpRoute.discoverTools` + `replaceMcpServerTools` 组合，
 *         仅当 identifier 能反推 serverId 时可用（`ensureTool` 不可用时的兜底）。
 * ========================================================================== */

/**
 * `McpRoute.ensureTool` 的稳定签名（本文件内自洽）。
 *
 * 契约：
 *   - 成功：返回可直接消费的 `ToolMeta`（`meta.tool` 必须是可重连包装器）；
 *   - 失败：返回 null（推荐）或抛错（local 会 catch 并视为失败）。
 *   - 输入 identifier 与现有 tooldb 查询兼容（`mcp::<sid>::<name>` /
 *     `mcp:<sid>:<name>` / unique llmName / unique name 均可）。
 *   - mcp 内部可自由实现 auto-install / auto-enable / 权限申请等动作，
 *     local 完全不感知。
 */
type McpEnsureToolFn = (
    identifier: string,
    options?: ResolveOptions,
) => Promise<ToolMeta | null>;

/**
 * 每次调用都重新探测（不缓存结果）：
 *   - mcp 是 process-wide 单例，但 `ensureTool` 可能在未来某次初始化之后
 *     才被注入；
 *   - 缓存 null 会错过"本次进程内首次可用"的时机；
 *   - 探测成本 = 一次属性读取，可忽略。
 */
function resolveEnsureFn(): McpEnsureToolFn | null {
    const route = appLife.mcpRoute as unknown as { ensureTool?: unknown };
    if (typeof route.ensureTool !== "function") return null;
    return (route.ensureTool as McpEnsureToolFn).bind(route);
}

/** 当前环境是否已具备 MCP ensure 能力。仅用于日志 / 诊断。 */
export function isMcpEnsureAvailable(): boolean {
    return resolveEnsureFn() !== null;
}

/**
 * 单工具 MCP ensure（内部实现）。
 *
 * 流程：
 *   1. `mcpRoute.ensureTool` 存在 → 直接调；成功即返回（**不回查 searchsrv**）。
 *   2. 否则，仅当 identifier 能反推 serverId 时，退化为
 *      `discoverTools` + `replaceMcpServerTools` 组合；
 *      写入 tooldb 后 `getToolMeta` 回读（此时 tooldb 必然命中，属正常路径）。
 *   3. 以上均失败 → 返回 null。
 */
async function ensureToolViaMcp(
    identifier: string,
    options: ResolveOptions,
): Promise<ToolMeta | null> {
    const id = identifier.trim();
    if (!id) return null;

    // ── 路径 1：mcp.ensureTool ────────────────────────────────
    const ensure = resolveEnsureFn();
    if (ensure) {
        try {
            const meta = await ensure(id, options);
            if (meta) {
                Logger.debug(
                    `[PAC][ensure] ensureTool 成功: id="${id}", ` +
                    `meta.id="${meta.id}", reason="${options.reason ?? "unknown"}"`,
                );
                return meta;
            }
            Logger.debug(
                `[PAC][ensure] ensureTool 未解析: id="${id}", ` +
                `reason="${options.reason ?? "unknown"}"，尝试 server 级兜底`,
            );
        } catch (e) {
            Logger.warn(
                `[PAC][ensure] ensureTool 失败: id="${id}", ` +
                `reason="${options.reason ?? "unknown"}": ${getErrorMessage(e)}`,
                e,
            );
        }
    }

    // ── 路径 2：server 级兜底（仅当能反推 serverId） ──────────
    const serverId = extractServerId(id);
    if (!serverId) return null;

    const loaded = await ensureServer(serverId, options);
    if (!loaded) return null;

    try {
        // 刚 replace 完命中概率极高；未命中属异常，返回 null 由上层按失败处理。
        return await appLife.globalToolDB.getToolMeta(id);
    } catch (e) {
        Logger.warn(
            `[PAC][ensure] 已加载 server 但未能取回工具元数据: ` +
            `serverId="${serverId}", id="${id}": ${getErrorMessage(e)}`,
            e,
        );
        return null;
    }
}

/**
 * MCP server 级 ensure（内部实现）。
 *
 * 流程分两阶段：
 *
 *   **阶段 1：通过 `mcpRoute.ensureTool` 触发 mcp 侧的"安装/启用/授权"闭环。**
 *
 *     使用标准批量 identifier `mcp:<sid>:*` 表达"整个 server"，交给 mcp
 *     侧解析。为什么必须走这一步：
 *       - `discoverTools` 语义是"发现**已启用** server 的工具"；未安装 /
 *         未启用的 server 会直接失败；
 *       - `ensureTool` 才是 catalog 安装 / 启用 / 权限申请的**唯一正式通道**；
 *       - bulk 场景若绕过 ensureTool，就会出现"首次引用 server 即报警"的
 *         用户可见症状（正是本次修复的根因）。
 *
 *     返回值的处理：
 *       - `ensureTool("mcp:<sid>:*")` 作为副作用调用：mcp 侧安装/启用完成
 *         后可能返回 null（因为确实无法返回一个具体 ToolMeta），**这属于
 *         正常成功**；真实工具列表由阶段 2 的 `discoverTools` 获取。
 *       - mcp 侧若对 `*` 形态不支持而抛错，则 debug 记录后继续阶段 2，
 *         绝不阻断 discover —— 保证本次修复在“mcp 侧尚未支持 server 级
 *         ensure”的环境下也不比旧行为更差。
 *
 *   **阶段 2：`discoverTools` + `replaceMcpServerTools`（与旧实现一致）。**
 *
 *     - `discoverTools` 成功 → `replaceMcpServerTools` 做**全量替换**；
 *     - `discoverTools` 抛错 → 返回 false，由上层 `loadMcpServerToolsBulk`
 *       归入 failed，上报 toast。
 */
async function ensureServer(
    serverId: string,
    options: ResolveOptions,
): Promise<boolean> {
    const sid = serverId.trim();
    if (!sid) return false;

    // ── 阶段 1：预检 —— 触发 mcp 侧的安装/启用 ───────────────────────────
    //
    // 传入 `mcp:<sid>:*`（标准批量 identifier）。
    // mcp 侧应把它理解为"确保整个 server 可用"：
    //   - 已安装 → 确保已启用；
    //   - 未安装 → 走 catalog 安装后启用；
    //   - 权限不足 → 依 config/code 场景申请。
    // 该调用**不关心返回值**：返回 null 不代表失败。
    const ensure = resolveEnsureFn();
    if (ensure) {
        try {
            await ensure(`mcp:${sid}:*`, options);
            Logger.debug(
                `[PAC][ensure] server 预检完成: serverId="${sid}", ` +
                `reason="${options.reason ?? "unknown"}"`,
            );
        } catch (e) {
            // 预检失败仅记录，不 return —— 原因：
            //   - mcp 侧可能暂不支持 `*` 形态的 identifier；
            //   - 该 server 也可能已经由其它路径（历史配置、手动启用）就绪。
            // 若 server 确实不可用，阶段 2 的 discoverTools 会再次失败，
            // 由上层按失败处理，不会漏报。
            Logger.debug(
                `[PAC][ensure] server 预检未完成（继续 discover）: ` +
                `serverId="${sid}", reason="${options.reason ?? "unknown"}": ` +
                `${getErrorMessage(e)}`,
            );
        }
    } else {
        Logger.debug(
            `[PAC][ensure] mcpRoute.ensureTool 不可用，server 预检被跳过: ` +
            `serverId="${sid}"`,
        );
    }

    // ── 阶段 2：discover + replace（与旧实现一致）───────────────────────
    try {
        const descriptors: McpToolDescriptor[] =
            await appLife.mcpRoute.discoverTools(sid);
        await appLife.globalToolDB.replaceMcpServerTools(sid, descriptors);
        Logger.debug(
            `[PAC][ensure] server 已加载: serverId="${sid}", ` +
            `tools=${descriptors.length}, reason="${options.reason ?? "unknown"}"`,
        );
        return true;
    } catch (e) {
        Logger.warn(
            `[PAC][ensure] server 加载失败: serverId="${sid}", ` +
            `reason="${options.reason ?? "unknown"}": ${getErrorMessage(e)}`,
            e,
        );
        return false;
    }
}

/* ============================================================================
 * 内部：searchdb 读取 + ensure 后的重读（bulk 场景）
 * ========================================================================== */

/**
 * 读 MCP 工具表（LanceDB / searchsrv）。
 *
 * 抽为独立函数以便 `resolveMcpServerToolRows` 在 ensure 后重读。
 * 异常语义与既有 loader 行为一致：返回 null（调用方按"读取失败"处理，
 * 不 throw，保持"可编译优先"的取舍）。
 */
async function readToolRowsSafe(serverId: string): Promise<ToolRow[] | null> {
    try {
        const toolTable = GlobalSearchDB.instance.tool;
        return serverId === "*"
            ? await toolTable.listToolsByScope({ source: "mcp" })
            : await toolTable.listMcpServerTools(serverId);
    } catch (e) {
        Logger.warn(
            `[PAC] 读取 MCP 工具表失败: serverId=${serverId}`,
            e,
        );
        return null;
    }
}

/* ============================================================================
 * 公开 API
 * ========================================================================== */

/**
 * 单工具解析：**先检索，未命中 + MCP 形态才 ensure**。
 *
 * 语义契约：
 *   - `getToolMeta` 命中 → 直接返回（不 ensure）；
 *   - 未命中且 `isMcpIdentifier(id)` → 尝试 MCP ensure；
 *     - 成功 → 返回 `ToolMeta`（不回查 searchsrv）；
 *     - 失败 / 非 MCP 形态 → null。
 *
 * 供 `materializeTools` / `loadExtraToolIds` 使用（它们本来就按单工具语义
 * 查询）。
 */
export async function resolveToolMeta(
    identifier: string,
    options: ResolveOptions = {},
): Promise<ToolMeta | null> {
    const id = identifier.trim();
    if (!id) return null;

    // 先检索既有路径（tooldb，主注册表）。未初始化等异常由 tooldb / 上游
    // waitToolDB 处理；这里不做二次 catch，保持行为与既有 `getToolMeta` 一致。
    const live = await appLife.globalToolDB.getToolMeta(id);
    if (live) return live;

    // 仅 MCP 形态才 ensure —— 纯 builtin / 未前缀 llmName 一律不触发。
    if (!isMcpIdentifier(id)) return null;

    return ensureToolViaMcp(id, options);
}

/**
 * 单工具解析（复数形态）：与 `resolveToolMeta` 语义一致，但**保留既有
 * `getToolMetas` 的多命中语义**。
 *
 * 为什么需要复数版本：
 *   `loadExternalTools` 的 builtin 分支原本使用 `getToolMetas`，在 identifier
 *   重名 / 前缀歧义的场景下可能返回多个工具（都由同一 alias 加到 toolSet）。
 *   本函数保持这个行为，只在**完全未命中**时才 ensure（ensure 每次只返回
 *   单个宏工具，不会产生"N 个工具"）。
 *
 * 供 `loadExternalTools` 使用。
 */
export async function resolveToolMetas(
    identifier: string,
    options: ResolveOptions = {},
): Promise<ToolMeta[]> {
    const id = identifier.trim();
    if (!id) return [];

    const metas = await appLife.globalToolDB.getToolMetas(id);
    if (metas.length > 0) return metas;

    if (!isMcpIdentifier(id)) return [];

    const single = await ensureToolViaMcp(id, options);
    return single ? [single] : [];
}

/**
 * MCP server 全部工具行的解析（bulk 场景）。
 *
 * 与单工具版的差异：
 *   - 直接读 searchdb 的 MCP 工具表（按 serverId 或 `*` 过滤），
 *     与 `loadMcpServerToolsBulk` 原本的查询路径完全一致；
 *   - 首次为空 + `serverId !== "*"`（明确 server）时，才 ensure 一次；
 *     ensure 内部会先触发 `mcpRoute.ensureTool("mcp:<sid>:*")` 走安装/启用
 *     闭环，再 discover —— 因此“首次引用未安装 server”也能自动恢复；
 *   - `serverId === "*"` 无法反推 target，不 ensure；
 *   - 返回 `ToolRow[]`（未做 name 过滤，让 loader 侧做业务过滤）；
 *   - 读取失败返回 null（与原 `readToolRows` 一致）。
 *
 * 供 `loadMcpServerToolsBulk` 使用。
 */
export async function resolveMcpServerToolRows(
    serverId: string,
    options: ResolveOptions = {},
): Promise<ToolRow[] | null> {
    const rows = await readToolRowsSafe(serverId);
    if (rows === null) return null;
    if (rows.length > 0) return rows;

    // 明确 server 才有 ensure 目标；`*` 无法反推，直接返回空表由调用方告警。
    if (serverId === "*") return rows;

    const loaded = await ensureServer(serverId, options);
    if (!loaded) return rows;

    // ensure 成功后重读；重读失败（极端）也返回 null，由调用方按读取失败处理。
    return await readToolRowsSafe(serverId);
}
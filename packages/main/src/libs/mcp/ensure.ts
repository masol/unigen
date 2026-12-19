// packages/main/src/libs/mcp/ensure.ts
//
// ─────────────────────────────────────────────────────────────
// MCP 服务的"ensure"编排：从 catalog 到就绪。
// ─────────────────────────────────────────────────────────────
//
// ── 本轮改动 ────────────────────────────────────────────────
//
//   1. `PLACEHOLDER_ENV_RE` / `hasPlaceholderEnvValue` 不再本地 copy ——
//      改为从 `$libs/packages/env-placeholder.js`（单一真相源）import。
//      canonical 定义在 `$libs/packages/env-placeholder.ts`；`$libs/packages/
//      manager/deps/types.ts` 那边也 re-export 同一份，消灭双真相源。
//
//   2. 文件头补「runtime 语义审计」段，明确：
//        - 安装 / ensure 期：占位符解析 + 校验（`PackageManager.#finalizeEnv`
//          调 resolver，resolver 内 `fs.stat().isFile()`）。
//        - 运行期（exec / MCP spawn）：**不做任何校验**，raw 透传。
//        - 本文件的 `migrateEnvIfPlaceholder` 属于「升级迁移」一次性路径，
//          是 ensure 期行为，非运行期 env 校验。
//
//   3. ✨ **`envMode` 支持，默认 `"inherit"`**（本轮默认值反转）。
//
//      背景：Node.js `child_process.spawn(cmd, args, { env })` 的 `env`
//      是**替换**语义（不是 merge）。`@ai-sdk/mcp` 的 `StdioMCPTransport`
//      直接把 `transport.env` 作为 spawn 的 `env` —— 一旦 catalog 里配了
//      任意一个 env 键（如 agent-browser 的 `AGENT_BROWSER_EXECUTABLE_PATH`），
//      子进程的 `DISPLAY / WAYLAND_DISPLAY / XDG_RUNTIME_DIR / PATH /
//      HOME / LD_LIBRARY_PATH / LANG` **全部丢失**。表现：
//        - WSL / Linux：GUI / headful 起不来，只能 fallback headless；
//        - Windows：可能直接 spawn 失败 / 找不到 node/npx/cmd；
//        - macOS：PATH / HOME 缺失导致工具链失效。
//
//      ✨ 本轮变更：默认从 `"replace"` 反转为 `"inherit"`。
//        - `"inherit"`（**默认**）：merge `process.env` + userEnv
//          （userEnv 覆盖同名键）；**当 userEnv 为空 / 未声明时返回
//          `undefined`**，让 StdioMCPTransport 走 spawn 默认继承（"继承
//          且无覆盖" === "什么都不传" ⇒ 更优：子进程跟随父进程运行时 env，
//          不需把整份 process.env 快照进 config + IPC + 序列化）。
//        - `"replace"`：显式 opt-in，只用 userEnv（旧行为）。
//
//      修复位置：`buildLocalConfig` / `buildLocalWithHttpTransport` 用
//      `applyEnvMode(entry, effectiveEnv)` 统一处理。
//
//      对 http/sse + prerequisite 同样生效 —— `buildPrerequisiteEnv` 把
//      `transport.env` 当作 **override**（见 prerequisite.ts 中的合并语义），
//      merge 结果整体塞进去之后，`DISPLAY` 等就自然透传到前置进程。
//
// ── env 占位符（runtime 语义审计）─────────────────────────────
//
// 【设计约定，非本轮新增、但需要一个显式的落款】：
//
//   ① 安装 / ensure 期（由 `$libs/packages/manager/manager.ts` 的
//      `#finalizeEnv` 执行）：
//        - 识别 `spec.env` 里整值形如 `||<key>||` 的占位符；
//        - 查 `DEPENDENCY_RESOLVERS[<key>]` → `resolver.resolve(ctx)`；
//        - resolver 内部做 `fs.stat().isFile()` **存在性检查**；
//        - 成功 → 回写 `spec.env[key] = <真实绝对路径>`，并写
//          `spec.envDeps[key] = <key>`（供后续自愈）；持久化到 `_state.json`。
//        - 失败 → 抛错，占位符**保留**（下次 ensure 重试）；`spec.envDeps`
//          与 `spec.env` 均保持原样。
//
//   ② 运行 / exec 期（`manager.exec` / MCP 子进程 spawn）：
//        - `manager.exec` 里 `env = { ...process.env, ...spec.env, ...options.env }`
//          是**纯 raw spread**；不校验、不做占位符替换；
//        - 本文件 `buildLocalConfig` / `buildLocalWithHttpTransport` 写 MCP
//          config 的 env 走 `resolveEffectiveEnv(entry)`：**取值**（state 里
//          已 resolved 的 `spec.env`），**不是校验**；
//        - ✨ **`applyEnvMode` 的空间**：它是"合并 process.env 作为兜底"，与
//          "校验 / 解析占位符" 是不同职责（前者是 spawn 语义对齐，后者是
//          env 值的正确性保证）。两者边界清晰：占位符解析仍只在
//          `#finalizeEnv`；env 是否继承 process.env，由 `envMode` 决定。
//        - 若 `spec.env` 里仍残留占位符（只可能出现在 ensure 失败路径上；
//          此时 `ensureInlineManagedPackage` 已经在 `status !== "ready"` 处
//          抛错，`buildLocalConfig` 不会执行到 `resolveEffectiveEnv`），
//          **不**在此处补救 —— 运行期不做逻辑，职责归 ensure 期。
//
//   ③ 唯一的"运行时占位符检测"在 `migrateEnvIfPlaceholder`：
//        - **调用点**：`ensureMcpServer` 的 `existing` 分支 → 是 **ensure**
//          （来一次 ensure 调用时），不是运行期；
//        - **目的**：给「升级前已落库、env 里还残留 `||browser||`」的旧
//          MCP config 做**一次性迁移**；
//        - **热路径**：`if (!hasPlaceholderEnvValue(currentEnv)) return null;`
//          —— 占位符未出现时立即返回，无开销；
//        - 与「运行期不做校验」不冲突。
//
// 【总结】：env 值的**检查与修正**都在安装 / ensure 期完成；运行期只做
// raw 透传。`envMode` 决定 spawn 时 env 是否继承父进程环境 — 这是
// **spawn 语义对齐**、不是占位符校验，逻辑单点放在 `applyEnvMode`。
// **没有任何运行期 stat / 正则 / 替换动作。**
//
// ── 职责 ─────────────────────────────────────────────────────
//
//   - 用户调用 `mcp::<sid>::<tool>` 时，若 sid 尚未配置，或已配置但未启用，
//     自动完成"添加配置 / 启用 → 安装依赖(或安装包) → 建立连接"。
//   - 与 mcp/connection 层的连接池解耦：本文件只负责"配置就绪"，
//     调用 `mcpRoute.upsertServer` 后再由 pool 的懒加载机制接管。
//
// 关键边界：
//   - **不**静态 import `configService` / `coderuntime` / `packages` / `tooldb`：
//     一律走动态 import（冷路径、无性能问题、避免层间循环）。
//   - `$libs/packages/env-placeholder.js` 是**唯一**的静态 import，且它零
//     运行时依赖（只含 1 个正则 + 1 个函数）；不形成任何层间循环。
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

import { hasPlaceholderEnvValue } from "$libs/packages/env-placeholder.js";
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
import { prepareMcpServer } from "./prepare/index.js";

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

    // ✨ 前置操作：对“最终会使用的配置”（新增 / 已有）统一执行一次。
    //   - 无命中策略 → no-op；
    //   - 命中且失败（用户取消 / 超时 / 异常）→ 抛错终止 ensure；
    //   - 这同时覆盖“已配置但账号/登录文件缺失”的自动扫码场景；
    //   - 把当前 prj 透传下去，避免依赖 acquireProjectWithNull 全局兜底。
    await prepareMcpServer(serverId, { prj });

    // ── 场景 1 & 2：配置已存在 ─────────────────────────────
    if (existing) {
        if (existing.enabled !== false) {
            await selfHealLocalPackage(serverId, options);

            // ✨ env 占位符迁移（升级路径，非运行期校验）。
            //   见 `migrateEnvIfPlaceholder` 注释。返回 null = 无需迁移
            //   （热路径：env 无占位符 / 已 resolved / 迁移未成功留待下次）。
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
 *
 * ⚠️ 调用点**必须**在 `resolveLocalCommand(entry)` **之后**——
 *    `resolveLocalCommand` 触发 `ensureWithSpec` → `#finalizeEnv`，
 *    解析结果写入 `state.spec.env`。
 *
 * 语义：**取值**（拿 resolved 值写 MCP config），**不是校验**。
 *   本函数**不**检测 / 替换占位符 —— 那是 ensure 期 `#finalizeEnv` 的职责。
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
 * ✨ 应用 `envMode`：决定子进程 spawn 时是否继承 `process.env`。
 *
 * **默认 `"inherit"`** —— 不需要在 catalog 里显式声明。这是跨平台 bug 的
 * 根治方案：
 *   - 用户 JSON 里只写 1 个 env 键（比如 `PORT`）通常是"在默认环境上
 *     加一项"，而不是"只保留 PORT，把 PATH / HOME / DISPLAY 全丢掉"；
 *   - Node.js `spawn(cmd, args, { env })` 的 `env` 是**替换**语义 —— 一旦
 *     catalog 里配了任意 env 键，`DISPLAY / PATH / HOME / LD_LIBRARY_PATH
 *     / LANG / XDG_RUNTIME_DIR` 都丢；`@ai-sdk/mcp` 的 `StdioMCPTransport`
 *     与 `PrerequisitePool` 都据此失效；
 *   - 会让 WSL 上的 agent-browser 探测不到显示器、只能 fallback headless，
 *     Windows 找不到 node/npx，macOS 工具链失效。
 *
 * 语义（详见 `types.ts::CatalogLocalServer.envMode`）：
 *   - `"inherit"`（**默认**）：merge `process.env` + userEnv（userEnv 覆盖
 *     同名键）；**userEnv 为空 / 未声明时返回 `undefined`** —— 让 spawn 走
 *     默认继承（等价，且避免一份大 hash 的序列化开场；子进程跟随父进程
 *     运行时 env 的变化也更好）；
 *   - `"replace"`（**显式 opt-in**）：只用 userEnv，保持历史行为。
 *
 * 调用约定：
 *   - 调用前必须已完成 `resolveLocalCommand` + `resolveEffectiveEnv`；
 *   - 只影响写入 `ConfigService` 的 `transport.env`，不涉及占位符解析
 *     （占位符归 `#finalizeEnv`）。
 */
function applyEnvMode(
    entry: CatalogLocalServer,
    userEnv: Record<string, string> | undefined,
): Record<string, string> | undefined {
    // `?? "inherit"` 兼底：从 LanceDB 恢复的**旧行**可能没有 envMode 字段
    //（本字段引入前写入的 payload）。loader 会给 JSON 新解析出的 entry
    // 填 `"inherit"`（zod default），但摆一份 `??` 是无成本保险。
    const mode = entry.envMode ?? "inherit";

    if (mode === "replace") {
        // 显式 opt-in 旧行为：只传 userEnv。
        return userEnv;
    }

    // inherit（默认）
    //   - userEnv 空 / 未声明 → 返回 undefined，**不**传 env 字段：
    //     StdioMCPTransport / PrerequisitePool 走 spawn 默认继承。
    //     "inherit 且无覆盖" === "什么都不传" —— 最简最好。
    //   - 否则 merge process.env 铺底 + userEnv 覆盖同名键。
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
 *
 * ── 为什么需要它 ────────────────────────────────────────────
 *   - 修复前 `buildLocalConfig` 把 raw 的 `entry.env`（含 `||browser||`）
 *     写进 configService → 旧 MCP config 里的 env 是占位符；
 *   - 修复后新 ensure 走 `buildLocalConfig` 能拿 resolved env，但已存在的
 *     config 不会重走 buildLocalConfig（走 existing 分支）；
 *   - 因此需要在 existing 分支里显式检测一次并刷新。
 *
 * ── 热路径开销 ──────────────────────────────────────────────
 *   - `existing.transport.env` 无占位符 → 立即 `return null`（no-op）；
 *     **常态** 下（升级后第一次 ensure 之后再走就不会触发）。
 *
 * ── 与「运行期不做校验」不冲突 ──────────────────────────────
 *   - 本函数是 ensure 期迁移，不是运行期（exec / MCP spawn 的 raw 透传）；
 *   - 本函数只在 `hasPlaceholderEnvValue(currentEnv)` 为真时执行。
 *
 * 返回：
 *   - `null`：无需迁移 / 迁移失败（不阻断 ensure）；调用方按原路径 upsert；
 *   - 非 `null`：调用方 `configService().setMcpServer(newCfg)` +
 *     `upsertServer(newCfg)`。
 */
async function migrateEnvIfPlaceholder(
    serverId: string,
    existing: McpServerConfig,
): Promise<McpServerConfig | null> {
    const t = existing.transport;
    const currentEnv = t.env;
    if (!currentEnv) return null;
    if (!hasPlaceholderEnvValue(currentEnv)) return null;

    // 先看 state 里有没有已 resolved 的 env（避免无谓的 resolveLocalCommand）。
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

    // 否则触发一次 resolveLocalCommand（幂等），让 `#finalizeEnv` 解析 spec.env。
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
                    url: auth.acquireUrl,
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
    // ✨ 写 MCP config 的 env 用 **resolved** 的 spec.env（非 catalog 原始
    //   entry.env 里的占位符）。**取值**不是校验。
    const effectiveEnv = await resolveEffectiveEnv(entry);
    // ✨ `envMode`（本轮）= 默认 inherit → merge `process.env` + effectiveEnv
    //   让子进程能见到 DISPLAY / PATH / HOME 等；effectiveEnv 为空时返回
    //   undefined，走 spawn 默认继承。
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

    // ✨ 用 resolved env 替代 entry.env（写 config 不做校验）。
    const effectiveEnv = await resolveEffectiveEnv(entry);
    // ✨ `envMode`（本轮）= 默认 inherit：前置进程同样受 Node.js spawn
    //   替换语义影响（`buildPrerequisiteEnv` 只透传最小集合：PATH / HOME /
    //   TMPDIR / LANG / LC_ALL / SHELL，不含 DISPLAY / WAYLAND_DISPLAY /
    //   XDG_RUNTIME_DIR）。merge 后作为 `transport.env` 传给
    //   `PrerequisitePool.acquire`，由 `buildPrerequisiteEnv` 作为 override
    //   二次合并（见 prerequisite.ts）。GUI 前置进程靠这条路拿显示环境。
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
        // ✨ 关键修复：把 `catalog.env`（可能含 `||browser||` 占位符）传进
        //   `PackageSpec.env` → ensure 期 `#finalizeEnv` 会解析占位符、
        //   做存在性检查、回写真实路径并持久化到 `_state.json`。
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

/**
 * 通过 `sync.ts` 的 `syncServerToToolDb` 走 **inflight 去重锁**：
 *   - `ensureMcpServer` 场景 3 的 fire-and-forget sync 与
 *     `bootMcpTools` 的 missing 补齐在同一时刻发起时，只执行一次
 *     discover + replace；
 *   - 若某条 `syncServerToToolDb` 已在 run，本次调用只是 `await`
 *     同一个 Promise，不重复 IO。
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
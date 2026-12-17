// packages/main/src/libs/mcp/client.ts
//
// MCP 客户端层。
//
// 相对于旧版本的关键改动：
//   1. 前置进程的**生命周期管理**（spawn / 诊断 / 环形缓冲 / terminate）
//      整体迁移到 `prerequisite.ts`；本文件不再直接 spawn。
//   2. `connectMcpServer(cfg, prerequisiteProcess?)`：
//      - 由连接池（ClientPool）预先 `acquire` 好前置进程并传入；
//      - 向后兼容：不传 `prerequisiteProcess` 且 `cfg.transport.prerequisiteCommand`
//        存在时，本函数会临时 `launchPrerequisite` 一次，并把进程句柄绑定到
//        返回的 client（`WeakMap`），由 `closeMcpClient` 负责 terminate；
//      - 这条兼容路径**不做池化**（测试用它隔离进程池）；
//        生产流中连接池会显式传 `process`。
//   3. `prerequisitesByClient` 的语义收窄：仅记录**兼容路径**下的进程；
//      池化路径下前置进程的生命周期归 `PrerequisitePool` 所有。
//
// ── 本次改动 ───────────────────────────────────────────────
//
//   兼容路径下 `launchPrerequisite` 现在**也**把 `cfg.transport.env`
//   透传给内联进程。原因：`testMcpServerConnection` 走的就是兼容路径；
//   用户在 UI 里"新增前测试"时填写的 env（端口 / API base / token 等）
//   必须生效，否则测出的结果与生产连接不一致。
//
//   注意：类型收窄用显式块（`if (t.type === "http" || t.type === "sse")`）
//   而不是复用 `needsInlinePrereq` 布尔变量——后者是 `boolean`，不会
//   让 TS 把 `t` 收窄到 http/sse，从而无法访问 `t.env`。
//
//   stdio 分支在 createMCPClient 之前新增一条 debug 日志，输出最终
//   的 `command` + `args`（必要时附 env keys，不打值）。用途：
//   - excel-mcp-server 等需要 argv（如 `stdio` 子命令）的 server 若
//     catalog 里缺 argvTemplate，`@ai-sdk/mcp` 只抛 "Connection closed"，
//     看不到 stderr；有了这条日志，就能直接从"args 是空的"定位问题。
//   - 与 `prerequisite.ts` 里对前置进程的 spawn 命令一致地暴露
//     "实际启动用的命令行"，保持两边观感对称。

import type {
    McpConnectionTestResult,
    McpServerInfo,
    McpTestServerConfig,
    McpToolInfo,
} from "$types/shared/mcp.js";
import { createMCPClient } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import type { Tool } from "ai";
import Logger from "electron-log/main.js";
import { performance } from "node:perf_hooks";
import { isFunction } from "radashi";
import {
    PREREQ_ATTEMPT_TIMEOUT_MS,
    PREREQ_INITIAL_DELAY_MS,
    PREREQ_RETRY_INTERVAL_MS,
    PREREQ_TOTAL_TIMEOUT_MS,
    launchPrerequisite,
    prerequisiteExitedError,
    sleepMs,
    type PrerequisiteProcess,
} from "./prerequisite.js";
import type { McpServerConfig } from "./type.js";

export type { PrerequisiteProcess } from "./prerequisite.js";

export type McpClient = Awaited<ReturnType<typeof createMCPClient>>;

export interface McpConnection {
    client: McpClient;
    tools: Record<string, Tool>;
}

// ─────────────────────────────────────────────────────────────
// 兼容路径：非池化前置进程句柄
// ─────────────────────────────────────────────────────────────
//
// 仅当调用方直接 `connectMcpServer(cfg)` 且**没有**先走
// `PrerequisitePool.acquire` 时才会在此登记内联进程。
// `closeMcpClient` 负责 terminate。
//
// 使用 WeakMap 而非 Map：McpClient 一旦被 GC，句柄随之消失（防止泄漏）；
// 池化路径不会写入此 Map —— 由 `PrerequisitePool` 统一管理。
const prerequisitesByClient = new WeakMap<McpClient, PrerequisiteProcess>();

function promiseWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`${label} 超时（${timeoutMs}ms）`));
        }, timeoutMs);
        promise.then(
            (v) => {
                clearTimeout(timer);
                resolve(v);
            },
            (e) => {
                clearTimeout(timer);
                reject(e);
            },
        );
    });
}

async function createMCPClientForConfig(
    cfg: McpServerConfig,
): Promise<McpClient> {
    const t = cfg.transport;
    switch (t.type) {
        case "http":
            return await createMCPClient({
                transport: { type: "http", url: t.url, headers: t.headers },
            });
        case "sse":
            return await createMCPClient({
                transport: { type: "sse", url: t.url, headers: t.headers },
            });
        case "stdio": {
            // 在 true spawn 之前打一条 debug 日志：便于排查
            // excel-mcp-server 这类"缺必需 argv 就立刻打印 usage 退出"的
            // 场景 —— `@ai-sdk/mcp` 的子进程退出被折叠为 "Connection closed"，
            // 没有 stderr 尾部。args 是空的话，日志里立刻能看出来。
            //
            // env：只打 key（不打值，避免敏感信息泄漏）；env 未传时
            // StdioMCPTransport 会继承父进程 env，也一并注明以便排查。
            const argsPreview =
                t.args && t.args.length > 0
                    ? JSON.stringify(t.args)
                    : "(无)";
            const envNote = t.env
                ? Object.keys(t.env).length > 0
                    ? ` envKeys=[${Object.keys(t.env).join(",")}]`
                    : " envKeys=(空对象，将继承父进程 env)"
                : " envKeys=(未传，继承父进程 env)";
            Logger.debug(
                `[MCP] [${cfg.id}] stdio 启动: ` +
                `command=${t.command} args=${argsPreview}${envNote}` +
                (t.cwd ? ` cwd=${t.cwd}` : ""),
            );
            return await createMCPClient({
                transport: new StdioMCPTransport({
                    command: t.command,
                    args: t.args,
                    env: t.env,
                    cwd: t.cwd,
                }),
            });
        }
    }
}

/**
 * 带前置进程就绪等待的连接重试循环。
 *
 * 语义（与旧实现一致）：
 *   - 先等 `PREREQ_INITIAL_DELAY_MS`；期间进程退出 → 立即抛
 *     `prerequisiteExitedError`；
 *   - 之后重试：单次 `PREREQ_ATTEMPT_TIMEOUT_MS`、间隔
 *     `PREREQ_RETRY_INTERVAL_MS`、总时长 `PREREQ_TOTAL_TIMEOUT_MS`；
 *   - 每次尝试前检查进程存活；
 *   - 全部失败 → 汇总最后一次错误后抛出。
 */
async function createClientWithPrerequisiteRetry(
    cfg: McpServerConfig,
    prereq: PrerequisiteProcess,
): Promise<McpClient> {
    await Promise.race([
        sleepMs(PREREQ_INITIAL_DELAY_MS),
        prereq.exitPromise,
    ]);
    if (prereq.exited) throw prerequisiteExitedError(prereq);

    const deadline =
        Date.now() + PREREQ_TOTAL_TIMEOUT_MS - PREREQ_INITIAL_DELAY_MS;
    let lastError: unknown;
    let attempts = 0;

    while (true) {
        attempts++;
        if (prereq.exited) throw prerequisiteExitedError(prereq);

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;

        const attemptTimeout = Math.min(
            remaining,
            PREREQ_ATTEMPT_TIMEOUT_MS,
        );

        try {
            return await promiseWithTimeout(
                createMCPClientForConfig(cfg),
                attemptTimeout,
                `MCP 连接尝试（第 ${attempts} 次）`,
            );
        } catch (e) {
            lastError = e;
        }

        if (prereq.exited) throw prerequisiteExitedError(prereq);

        const remainingForSleep = deadline - Date.now();
        if (remainingForSleep <= 0) break;
        await sleepMs(
            Math.min(PREREQ_RETRY_INTERVAL_MS, remainingForSleep),
        );
    }

    throw new Error(
        `[MCP] 连接超时（${PREREQ_TOTAL_TIMEOUT_MS}ms / ${attempts} 次）：` +
        `${lastError instanceof Error
            ? lastError.message
            : String(lastError ?? "未知错误")
        }`,
    );
}

/**
 * 建立一次 MCP 连接。
 *
 * @param cfg 已通过 zod 校验的 server 配置
 * @param prerequisiteProcess
 *   - **池化路径**（生产环境）：由 `PrerequisitePool.acquire` 传入；
 *     本函数只用它做就绪等待，退出 / 终止由池统一处理，本函数不重复清理；
 *   - **未传**（测试 / 兼容）：若 `cfg.transport.prerequisiteCommand` 存在，
 *     会临时 spawn 一个内联进程，绑定到 client；`closeMcpClient` 时终止。
 *     这条路径**不经过前置进程池**，避免测试污染池状态。
 */
export async function connectMcpServer(
    cfg: McpServerConfig,
    prerequisiteProcess?: PrerequisiteProcess,
): Promise<McpConnection> {
    const t = cfg.transport;

    if ((t.type === "http" || t.type === "sse") && t.issuerUrl) {
        throw new Error(
            `[MCP] OAuth issuer URL 尚未支持: ${t.issuerUrl}。` +
            `请先移除该字段，或改用 Bearer Token / API Key 等鉴权方式。`,
        );
    }

    let inlinePrereq: PrerequisiteProcess | undefined;
    if (
        !prerequisiteProcess &&
        (t.type === "http" || t.type === "sse") &&
        t.prerequisiteCommand?.trim()
    ) {
        inlinePrereq = launchPrerequisite(
            t.prerequisiteCommand.trim(),
            t.env,
        );
    }
    if (inlinePrereq) {
        Logger.debug(
            `[MCP] [${cfg.id}] 启动临时前置应用（兼容路径）: ${inlinePrereq.command}`,
        );
    }

    const effectivePrereq = prerequisiteProcess ?? inlinePrereq;
    let client: McpClient | undefined;

    try {
        client = effectivePrereq
            ? await createClientWithPrerequisiteRetry(cfg, effectivePrereq)
            : await createMCPClientForConfig(cfg);

        if (inlinePrereq) prerequisitesByClient.set(client, inlinePrereq);

        const tools = (await client.tools()) as Record<string, Tool>;
        Logger.debug(
            `[MCP] [${cfg.id}] 已连接，发现 ${Object.keys(tools).length} 个工具。`,
        );
        return { client, tools };
    } catch (e) {
        if (client) {
            await closeMcpClient(cfg.id, client);
        } else if (inlinePrereq) {
            try {
                await inlinePrereq.terminate();
            } catch (err) {
                Logger.warn(
                    `[MCP] [${cfg.id}] 临时前置应用终止异常:`,
                    err,
                );
            }
        }
        throw e;
    }
}

/**
 * 关闭一个 MCP 客户端。
 *
 * **职责边界**：
 *   - 池化路径下，前置进程句柄不在 WeakMap 中，本函数只关 MCP 客户端；
 *     前置进程由 `PrerequisitePool` 借还 + idle 关闭；
 *   - 兼容路径下，本函数负责 terminate 临时前置进程。
 */
export async function closeMcpClient(
    serverId: string,
    client: McpClient,
): Promise<void> {
    const prereq = prerequisitesByClient.get(client);
    if (prereq) prerequisitesByClient.delete(client);

    const clientClose = client.close().catch((e) => {
        Logger.warn(`[MCP] [${serverId}] 关闭异常:`, e);
    });
    const prereqClose = prereq
        ? prereq.terminate().catch((e) => {
            Logger.warn(
                `[MCP] [${serverId}] 临时前置应用关闭异常:`,
                e,
            );
        })
        : Promise.resolve();

    await Promise.all([clientClose, prereqClose]);
}

/** 从一个 AI SDK Tool 的 description 字段中静态化出字符串（可能是函数形式） */
export function resolveMcpToolDescription(t: Tool): string {
    const d = (t as { description?: unknown }).description;
    if (typeof d === "string") return d;
    if (isFunction(d)) {
        try {
            const r = (d as (options: { context: unknown }) => string)({
                context: undefined,
            });
            return typeof r === "string" ? r : "";
        } catch {
            return "";
        }
    }
    return "";
}

function readOptionalString(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function resolveServerInfo(
    client: McpClient,
    transportType: string,
): McpServerInfo | undefined {
    const raw = (client as { serverInfo?: unknown }).serverInfo;
    if (!raw || typeof raw !== "object") return undefined;

    const info = raw as Record<string, unknown>;
    const version = readOptionalString(info.version);
    const title = readOptionalString(info.title);
    const name = readOptionalString(info.name) ?? version ?? transportType;

    return {
        name,
        version: version ?? "unknown",
        ...(title ? { title } : {}),
    };
}

function resolveProtocolVersion(client: McpClient): string | undefined {
    const init = (
        client as { initializeResult?: { protocolVersion?: unknown } }
    ).initializeResult;
    return readOptionalString(init?.protocolVersion);
}

/**
 * 一次性连接测试（面向 UI「新增前试连」）。
 *
 * 行为：
 *   - 若配置声明了 `prerequisiteCommand`，本次测试走**内置兼容路径**：
 *     临时 spawn、测试、terminate；**不进入 `PrerequisitePool`**
 *     （测试是短时、与生产连接解耦的动作，池化会让它反而受连接池空闲超时影响）；
 *   - 测试本身不阻塞、不写任何持久状态；
 *   - 全部资源（client + 前置进程）在 finally 中清理。
 */
export async function testMcpServerConnection(
    cfg: McpTestServerConfig,
): Promise<McpConnectionTestResult> {
    const startedAt = performance.now();
    const serverId =
        readOptionalString(cfg.id) ??
        readOptionalString(cfg.name) ??
        "<mcp-test>";
    let client: McpClient | undefined;

    try {
        const connection: McpConnection = await connectMcpServer({
            ...cfg,
            id: serverId,
        });
        client = connection.client;

        const serverInfo = resolveServerInfo(client, cfg.transport.type);
        if (!serverInfo) {
            throw new Error(
                `MCP server 未上报握手信息（serverInfo）: ${serverId}`,
            );
        }

        const tools: McpToolInfo[] = Object.entries(connection.tools).map(
            ([name, tool]) => {
                const description = resolveMcpToolDescription(tool);
                return description ? { name, description } : { name };
            },
        );

        const protocolVersion = resolveProtocolVersion(client);

        return {
            ok: true,
            latencyMs: Math.round(performance.now() - startedAt),
            serverInfo,
            tools,
            ...(protocolVersion ? { protocolVersion } : {}),
        };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return {
            ok: false,
            latencyMs: Math.round(performance.now() - startedAt),
            tools: [],
            error: message || "MCP 连接测试失败",
        };
    } finally {
        if (client) {
            await closeMcpClient(serverId, client);
        }
    }
}
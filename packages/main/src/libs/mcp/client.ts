// packages/main/src/libs/mcp/client.ts
//
// MCP 客户端层。
//
// ── 本轮改动 ────────────────────────────────────────────────
//
//   1. ✨ `connectMcpServer(cfg, prerequisiteProcess?, cwdOverride?)` —— 新增
//      第三参数 `cwdOverride`。用于**覆盖** cfg.transport.cwd（stdio 场景）。
//      优先级：`cwdOverride ?? cfg.transport.cwd ?? undefined`。
//      由连接层在 projectScoped 且解析到项目 cwd 时传入。
//   2. `createMCPClientForConfig(cfg, cwdOverride?)`：stdio 分支用
//      `effectiveCwd = cwdOverride ?? t.cwd`，其它分支忽略该参数。
//   3. `createClientWithPrerequisiteRetry(cfg, prereq, cwdOverride?)`：
//      retry 循环单次尝试也接受 cwdOverride（虽然 http/sse 分支不使用它；
//      保持签名对齐，未来扩展用）。
//   4. 不传递之处（http/sse + 无 prerequisite）：HTTP/SSE 没有进程，
//      cwd 无意义，`cwdOverride` 只影响 stdio 分支。
//   5. 其它行为（重试循环、诊断、测试连接）保持完全不变。
//
// ── 相对上一轮"envMode/日志订正"的变更 ─────────────────────
//
//   - 原有 envMode 相关注释和日志保留不动；
//   - 新增关于 cwdOverride 的最小说明；不改动 stdio 日志格式，
//     仅确保 `command / args / envKeys / cwd` 全部可见（方便排查）。
//
// ── 一些既有约束 ────────────────────────────────────────────
//
//   - `connectMcpServer` 兼容旧签名：调用方式 `(cfg)` / `(cfg, prereq)`
//     或 `(cfg, prereq, cwd)` 均合法。旧调用者无需改动。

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

/**
 * 根据 McpServerConfig 创建 MCP 客户端。
 *
 * ✨ 本轮新增 `cwdOverride`：仅用于 **stdio** 分支的 spawn cwd。
 * 优先级：`cwdOverride ?? t.cwd ?? undefined`。
 *
 * 为什么不在 http/sse 分支也使用 cwdOverride：
 *   - http/sse 连接的是 URL；不存在子进程，没有 cwd 概念；
 *   - http/sse 的"前置进程"由调用方（连接层）通过 `PrerequisitePool` 单独管理，
 *     cwd 由那里处理；
 *   - 传了也无用，反而增加混淆。这里显式忽略。
 */
async function createMCPClientForConfig(
    cfg: McpServerConfig,
    cwdOverride?: string,
    protocolVersionDiscovery?: boolean,
): Promise<McpClient> {
    const t = cfg.transport;
    const discoveryOpt: { protocolVersionDiscovery?: boolean } =
        protocolVersionDiscovery === undefined
            ? {}
            : { protocolVersionDiscovery };
    switch (t.type) {
        case "http":
            return await createMCPClient({
                transport: { type: "http", url: t.url, headers: t.headers },
                ...discoveryOpt,
            });
        case "sse":
            return await createMCPClient({
                transport: { type: "sse", url: t.url, headers: t.headers },
                ...discoveryOpt,
            });
        case "stdio": {
            const effectiveCwd = cwdOverride ?? t.cwd;
            // Fix: FastMCP 4.x / 大多数 Python MCP server 只支持 legacy protocol
            // (2025-11-25 等)。v7 SDK 默认 protocolVersionDiscovery=true 会先发
            // server/discover 探针；FastMCP 返回 -32022 等 modern-protocol error，
            // 按 SDK 文档「-32022 不触发回退 initialize」，于是被兜成
            // "connection is serving 2026-07-28; the initialize handshake is
            // not accepted"。显式关闭 discovery → 直接走 legacy initialize。
            const pvd = protocolVersionDiscovery ?? false;
            const argsPreview =
                t.args && t.args.length > 0
                    ? JSON.stringify(t.args)
                    : "(无)";
            const envNote = t.env
                ? Object.keys(t.env).length > 0
                    ? ` envKeys=[${Object.keys(t.env).join(",")}]`
                    : " envKeys=(空对象 → 替换语义，会清空父进程 env；通常不应出现)"
                : " envKeys=(未传，继承父进程 env)";
            Logger.debug(
                `[MCP] [${cfg.id}] stdio 启动: ` +
                `command=${t.command} args=${argsPreview}${envNote}` +
                (effectiveCwd ? ` cwd=${effectiveCwd}` : "") +
                ` protocolVersionDiscovery=${pvd}`,
            );
            return await createMCPClient({
                transport: new StdioMCPTransport({
                    command: t.command,
                    args: t.args,
                    ...(t.env !== undefined ? { env: t.env } : {}),
                    ...(effectiveCwd !== undefined
                        ? { cwd: effectiveCwd }
                        : {}),
                }),
                protocolVersionDiscovery: pvd,
            });
        }
    }
}

/**
 * 带前置进程就绪等待的连接重试循环。
 *
 * ✨ 本轮：签名再加 `cwdOverride` —— 虽然 http/sse 分支不用 cwd，但
 * 为保持与 `connectMcpServer` 一致且以备将来改用 stdio + prerequisite
 * （罕见组合）时也能生效。
 */
async function createClientWithPrerequisiteRetry(
    cfg: McpServerConfig,
    prereq: PrerequisiteProcess,
    cwdOverride?: string,
    protocolVersionDiscovery?: boolean,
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

        const attemptTimeout = Math.min(remaining, PREREQ_ATTEMPT_TIMEOUT_MS);

        try {
            return await promiseWithTimeout(
                createMCPClientForConfig(
                    cfg,
                    cwdOverride,
                    protocolVersionDiscovery,
                ),
                attemptTimeout,
                `MCP 连接尝试（第 ${attempts} 次）`,
            );
        } catch (e) {
            lastError = e;
        }

        if (prereq.exited) throw prerequisiteExitedError(prereq);

        const remainingForSleep = deadline - Date.now();
        if (remainingForSleep <= 0) break;
        await sleepMs(Math.min(PREREQ_RETRY_INTERVAL_MS, remainingForSleep));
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
 * @param cfg  已通过 zod 校验的 server 配置
 * @param prerequisiteProcess
 *   - 池化路径：由 `PrerequisitePool.acquire` 传入；退出 / 终止由池统一处理；
 *   - 未传（测试 / 兼容）：若 `cfg.transport.prerequisiteCommand` 存在，会
 *     临时 spawn 一个内联进程，绑定到 client。
 * @param cwdOverride
 *   ✨ 本轮新增：仅影响 **stdio** 分支的 spawn cwd；不改变兼容路径的
 *   前置进程依赖（前置进程 cwd 由 `PrerequisitePool.acquire(..., cwd)` 处理）。
 *
 *   - `undefined` → 尝试 `cfg.transport.cwd`（若有）→ 都没有 → 走 spawn 默认
 *   - 非 `undefined` → 直接覆盖；
 */
export async function connectMcpServer(
    cfg: McpServerConfig,
    prerequisiteProcess?: PrerequisiteProcess,
    cwdOverride?: string,
    protocolVersionDiscovery?: boolean,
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
            ? await createClientWithPrerequisiteRetry(
                cfg,
                effectivePrereq,
                cwdOverride,
                protocolVersionDiscovery,
            )
            : await createMCPClientForConfig(
                cfg,
                cwdOverride,
                protocolVersionDiscovery,
            );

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
        // 测试连接不传 cwdOverride，行为与旧版一致（catalog 的 cwd 生效）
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
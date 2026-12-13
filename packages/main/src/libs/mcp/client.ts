// packages/main/src/libs/mcp/client.ts
import { createMCPClient } from "@ai-sdk/mcp";
// stdio 传输的子路径导出名请以本地 @ai-sdk/mcp 实际导出为准。
import type {
    McpConnectionTestResult,
    McpServerInfo,
    McpTestServerConfig,
    McpToolInfo,
} from "$types/shared/mcp.js";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import type { Tool } from "ai";
import Logger from "electron-log/main.js";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { isFunction } from "radashi";
import type { McpServerConfig } from "./type.js";

export type McpClient = Awaited<ReturnType<typeof createMCPClient>>;

export interface McpConnection {
    client: McpClient;
    tools: Record<string, Tool>;
}

// ─────────────────────────────────────────────────────────────
// 前置应用（本地进程）
// ─────────────────────────────────────────────────────────────
//
// 语义：sse/http transport 可选地声明一个“先决进程”(`prerequisiteCommand`)。
// 该进程必须在建立 MCP 连接之前启动并保持存活；连接成功前进程退出视为失败。
//
// 生命周期：
//   - connectMcpServer 时启动；
//   - 连接成功后写入 prerequisitesByClient（以 client 为键）；
//   - closeMcpClient 时终止（idle 超时 / 配置变更 / 应用退出 / 测试结束）。
//
// 判定策略：
//   1. 启动后先等 1s；期间进程退出 → 立即失败（携带 exitCode/signal）；
//   2. 之后进入重试循环：
//      - 单次尝试上限 2s；
//      - 尝试间隔 500ms；
//      - 总时长上限 15s（含初始 1s）；
//      - 进程任一次退出 → 立即失败；
//      - 每次尝试前检查一次进程存活，避免向死进程发送请求；
//   3. 全部失败 → 汇总最后一次错误后抛出。
//
// 进程组语义（关键 —— 长时间运行的安全边界）：
//   - Unix：以 `detached: true` 创建独立进程组；terminate 时通过
//     `process.kill(-pid)` 向整棵子进程树下发 SIGTERM / SIGKILL。
//     否则 `bash -lc 'npx ...'` 只会杀掉 bash，npx→node 会变成孤儿
//     （在 idle 超时、配置变更、应用退出时尤其明显）。
//   - Windows：不用 detached（会弹控制台窗口），改用 `taskkill /T /F`
//     杀整树，效果等价。
//
// 可观测性：
//   - 保留子进程 stdout/stderr 末尾 32 行；连接失败时完整拼进错误信息；
//   - 保留 exitCode / signal；对 PATH / 权限 / ENOENT 常见坑做启发式诊断。

/** 启动后等待进程就绪的初始延迟。 */
const PREREQ_INITIAL_DELAY_MS = 1000;
/** 从启动到连接成功的最长总时长（含初始延迟）。 */
const PREREQ_TOTAL_TIMEOUT_MS = 15000;
/** 单次连接尝试的超时（防止某一次尝试无限挂起）。 */
const PREREQ_ATTEMPT_TIMEOUT_MS = 2000;
/** 两次尝试之间的等待间隔。 */
const PREREQ_RETRY_INTERVAL_MS = 500;
/** SIGTERM 后等待退出、再发 SIGKILL 的宽限期。 */
const PREREQ_TERMINATE_GRACE_MS = 3000;
/** 诊断用环形缓冲：最多保留多少行。 */
const PREREQ_TAIL_MAX_LINES = 32;
/** 诊断用环形缓冲：单行最多多少字符（超出截断）。 */
const PREREQ_TAIL_MAX_LINE_LEN = 1024;

interface PrerequisiteProcess {
    readonly command: string;
    readonly exited: boolean;
    readonly exitCode: number | null;
    readonly exitSignal: NodeJS.Signals | null;
    readonly exitError: Error | null;
    readonly stderrTail: string;
    readonly stdoutTail: string;
    readonly exitPromise: Promise<void>;
    terminate(): Promise<void>;
}

function sleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function makeTailBuffer(
    maxLines: number,
    maxLineLen = PREREQ_TAIL_MAX_LINE_LEN,
) {
    const lines: string[] = [];
    let partial = "";
    const truncate = (line: string): string =>
        line.length > maxLineLen ? line.slice(0, maxLineLen) + "…" : line;

    return {
        push(chunk: string): void {
            partial += chunk;
            let idx: number;
            while ((idx = partial.indexOf("\n")) >= 0) {
                const line = partial.slice(0, idx);
                partial = partial.slice(idx + 1);
                lines.push(truncate(line));
                if (lines.length > maxLines) lines.shift();
            }
            const cap = maxLineLen * 4;
            if (partial.length > cap) partial = partial.slice(-cap);
        },
        text(): string {
            const out = [...lines];
            if (partial) out.push(truncate(partial));
            return out.join("\n");
        },
    };
}

/**
 * 构建受控的子进程环境变量。
 *
 * 背景：spawn 的 env 默认等于 process.env，会把父进程（Electron 主进程）
 * 中的任意变量（例如 MODE=development）一并传给子进程，导致命令行为异常。
 * 这里只透传运行命令所需的最小集合，避免污染。
 *
 * 注意：PATH 必须保留。Node 文档明确说明，若设置了 env 但不包含 PATH，
 * Unix 下会回退到极简默认路径（/usr/bin:/bin），大概率导致 node / npx 找不到。
 */
function buildPrerequisiteEnv(): NodeJS.ProcessEnv {
    const isWin = process.platform === "win32";

    const env: NodeJS.ProcessEnv = {
        // 必须：定位 node / npx / npm 等可执行文件
        PATH: process.env.PATH,

        // npx / npm 缓存目录依赖 HOME（Windows 为 USERPROFILE）
        ...(isWin
            ? { USERPROFILE: process.env.USERPROFILE }
            : { HOME: process.env.HOME }),

        // 临时目录（三者按平台存在其一或全部）
        TMPDIR: process.env.TMPDIR,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
    };

    if (!isWin) {
        // 保证子进程输出编码与日志采集一致，并保留用户预期的 shell
        env.LANG = process.env.LANG;
        env.LC_ALL = process.env.LC_ALL;
        env.SHELL = process.env.SHELL;
    }

    // 如需透传特定变量（例如 API Key），在此显式补充：
    // env.MY_WEBSEARCH_API_KEY = process.env.MY_WEBSEARCH_API_KEY;

    // 清除值为 undefined 的键，保持环境干净
    for (const key of Object.keys(env)) {
        if (env[key] === undefined) delete env[key];
    }

    return env;
}

/**
 * 启动前置应用进程。
 *
 * 关键点（相对“直接 spawn”的差异）：
 *   - `detached: !isWin`：Unix 下创建独立进程组，让 `bash -lc 'npx ...'`
 *     整棵子进程树都可以用 `process.kill(-pid)` 一次性清理；
 *     Windows 不 detached（会弹控制台），用 taskkill /T /F 杀树。
 *   - `stdio: ["ignore", "pipe", "pipe"]`：stdin 关闭防止交互卡死；
 *     stdout/stderr 必须消费，否则 64KB 管道满会阻塞子进程。
 *   - `shell: true`：保留 shell 解析（用户可写 `cd x && npm start`）。
 *   - `env: buildPrerequisiteEnv()`：不继承父进程全部环境变量，
 *     避免 MODE=development 之类的变量污染子进程。
 */
function launchPrerequisite(command: string): PrerequisiteProcess {
    const isWin = process.platform === "win32";
    const stderrTail = makeTailBuffer(PREREQ_TAIL_MAX_LINES);
    const stdoutTail = makeTailBuffer(PREREQ_TAIL_MAX_LINES);

    const proc = spawn(command, {
        shell: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !isWin,
        env: buildPrerequisiteEnv(),
    });

    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => stdoutTail.push(chunk));
    proc.stderr?.on("data", (chunk: string) => stderrTail.push(chunk));

    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let exitError: Error | null = null;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
    });

    proc.on("exit", (code, signal) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
        resolveExit();
    });
    proc.on("error", (err) => {
        exited = true;
        exitError = err;
        resolveExit();
    });

    void exitPromise.then(() => {
        Logger.debug(
            `[MCP] 前置应用已退出` +
            `（code=${exitCode ?? "?"}, signal=${exitSignal ?? "-"}）：${command}`,
        );
    });

    /** 向整棵子进程树发送信号；Unix 用 -pid 打进程组，回退到单进程。 */
    const trySignal = (sig: NodeJS.Signals): void => {
        if (isWin) return;
        try {
            process.kill(-proc.pid!, sig);
            return;
        } catch {
            // 进程组不存在 / 已经退出 → 回退到单进程 kill
        }
        try {
            proc.kill(sig);
        } catch {
            // ignore
        }
    };

    return {
        command,
        get exited() {
            return exited;
        },
        get exitCode() {
            return exitCode;
        },
        get exitSignal() {
            return exitSignal;
        },
        get exitError() {
            return exitError;
        },
        get stderrTail() {
            return stderrTail.text();
        },
        get stdoutTail() {
            return stdoutTail.text();
        },
        exitPromise,
        async terminate() {
            if (exited || !proc.pid) return;
            const pid = proc.pid;

            if (isWin) {
                await new Promise<void>((resolve) => {
                    const killer = spawn(
                        "taskkill",
                        ["/pid", String(pid), "/T", "/F"],
                        { windowsHide: true, stdio: "ignore" },
                    );
                    killer.once("exit", () => resolve());
                    killer.once("error", () => resolve());
                });
                return;
            }

            trySignal("SIGTERM");
            const timedOut = await Promise.race([
                exitPromise.then(() => false),
                sleepMs(PREREQ_TERMINATE_GRACE_MS).then(() => true),
            ]);
            if (timedOut && !exited) trySignal("SIGKILL");
        },
    };
}

/** 以 client 为键的前置进程索引：`closeMcpClient` 时据此终止。 */
const prerequisitesByClient = new WeakMap<McpClient, PrerequisiteProcess>();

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
        case "stdio":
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

function buildPrerequisiteDiagnosis(
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null,
    stderrTail: string,
): string {
    if (exitSignal && exitSignal !== "SIGTERM" && exitSignal !== "SIGINT") {
        return `进程被信号终止（${exitSignal}）；可能是内存不足（OOM）、权限或程序崩溃。`;
    }
    if (
        /env:\s+[^\n]*No such file or directory/i.test(stderrTail) ||
        /(?:node|npx|npm|yarn|pnpm|pnpx)[^\n]*(?:command )?not found/i.test(
            stderrTail,
        )
    ) {
        return (
            "疑似 PATH 问题：命令内部依赖 PATH 中的 node / npx / npm 等，" +
            "而 Electron 从桌面启动时的 PATH 通常不含 nvm / asdf / volta 目录。" +
            "可改用登录 shell 包裹命令（例如 `bash -lc '<你的命令>'`）。"
        );
    }
    if (/permission denied|EACCES/i.test(stderrTail)) {
        return "疑似权限问题：请检查该命令对应文件是否可执行（chmod +x）。";
    }
    if (/ENOENT/i.test(stderrTail)) {
        return "命令或依赖文件不存在：请检查 prerequisiteCommand 的路径与拼写。";
    }
    if (exitCode !== null && exitCode !== 0) {
        return `进程以非零退出码结束（exitCode=${exitCode}）。`;
    }
    return "";
}

function prerequisiteExitedError(prereq: PrerequisiteProcess): Error {
    const stderrTrim = prereq.stderrTail.trim();
    const stdoutTrim = prereq.stdoutTail.trim();
    const tail = stderrTrim || stdoutTrim;

    const detail = prereq.exitError
        ? prereq.exitError.message
        : prereq.exitSignal
            ? `进程被信号终止（${prereq.exitSignal}）`
            : prereq.exitCode !== null
                ? `进程以退出码 ${prereq.exitCode} 结束`
                : "进程已退出（原因未知）";

    const diagnosis = buildPrerequisiteDiagnosis(
        prereq.exitCode,
        prereq.exitSignal,
        stderrTrim,
    );

    const parts: string[] = [`[MCP] 前置应用进程已退出：${detail}`];
    if (diagnosis) parts.push(`诊断：${diagnosis}`);
    if (tail) parts.push(`--- stderr/stdout 末尾 ---\n${tail}`);

    return new Error(parts.join("\n"));
}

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

        const attemptTimeout = Math.min(remaining, PREREQ_ATTEMPT_TIMEOUT_MS);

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

export async function connectMcpServer(
    cfg: McpServerConfig,
): Promise<McpConnection> {
    const t = cfg.transport;

    if ((t.type === "http" || t.type === "sse") && t.issuerUrl) {
        throw new Error(
            `[MCP] OAuth issuer URL 尚未支持: ${t.issuerUrl}。` +
            `请先移除该字段，或改用 Bearer Token / API Key 等鉴权方式。`,
        );
    }

    const prereqCommand =
        t.type === "http" || t.type === "sse"
            ? t.prerequisiteCommand?.trim()
            : undefined;
    const prereq = prereqCommand
        ? launchPrerequisite(prereqCommand)
        : undefined;
    if (prereq) {
        Logger.debug(`[MCP] [${cfg.id}] 启动前置应用: ${prereqCommand}`);
    }

    let client: McpClient | undefined;
    try {
        client = prereq
            ? await createClientWithPrerequisiteRetry(cfg, prereq)
            : await createMCPClientForConfig(cfg);

        if (prereq) prerequisitesByClient.set(client, prereq);

        const tools = (await client.tools()) as Record<string, Tool>;
        Logger.debug(
            `[MCP] [${cfg.id}] 已连接，发现 ${Object.keys(tools).length} 个工具。`,
        );
        return { client, tools };
    } catch (e) {
        if (client) {
            await closeMcpClient(cfg.id, client);
        } else if (prereq) {
            try {
                await prereq.terminate();
            } catch (err) {
                Logger.warn(
                    `[MCP] [${cfg.id}] 前置应用终止异常:`,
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
                `[MCP] [${serverId}] 前置应用关闭异常:`,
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
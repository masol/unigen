import { z } from 'zod';

export const mcpStdioTransportSchema = z
    .object({
        type: z.literal('stdio'),
        command: z.string().min(1),
        args: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
        cwd: z.string().optional(),
    })
    .strict();

/**
 * sse / http 传输共享的远端字段（唯一真相源）。
 * 若未来两者开始分化，只在对应 schema 中追加字段即可。
 */
const mcpRemoteTransportBaseFields = {
    url: z.string().min(1),
    headers: z.record(z.string(), z.string()).optional(),
    /**
     * 前置应用（`prerequisiteCommand`）启动时使用的环境变量。
     *
     * 语义（明确边界以避免误用）：
     *   - http / sse 本身是**网络**传输，不会读 env；该字段**只**作用于
     *     `prerequisiteCommand` 启动的本机进程 —— 也就是"让前置工具看见
     *     API key / PATH / 自定义变量"的唯一途径；
     *   - 对 **stdio**：请使用 `mcpStdioTransportSchema.env`（那是 MCP server
     *     进程自身的 env），与本字段无关；
     *   - 合并语义：**覆盖**父进程同名变量；未声明的变量沿用 `buildPrerequisiteEnv`
     *     的"最小透传"清单（PATH / HOME / TMP 等）。
     *
     * 例子：
     *   ```jsonc
     *   {
     *     "transport": {
     *       "type": "http",
     *       "url": "http://127.0.0.1:3000/mcp",
     *       "prerequisiteCommand": "bash -lc 'cd ~/proxy && npm start'",
     *       "env": { "PORT": "3000", "API_BASE": "https://api.example.com" }
     *     }
     *   }
     *   ```
     */
    env: z.record(z.string(), z.string()).optional(),
    /**
     * 前置应用：连接前必须启动的本机进程命令（通过 shell 执行）。
     * 连接建立前进程退出即视为失败；进程存活但 15 秒内仍无法连接
     * 也视为失败。仅在 sse / http 传输下生效。
     */
    prerequisiteCommand: z.string().trim().min(1).optional(),
    /**
     * OAuth 2.0 issuer URL（discovery 文档根地址）。
     * 当前版本尚未支持动态发现；写入后会在连接/测试时直接报错，
     * 仅作为配置存储以便将来启用。
     */
    issuerUrl: z.url().optional(),
} satisfies z.ZodRawShape;

export const mcpSseTransportSchema = z
    .object({
        type: z.literal('sse'),
        ...mcpRemoteTransportBaseFields,
    })
    .strict();

export const mcpHttpTransportSchema = z
    .object({
        type: z.literal('http'),
        ...mcpRemoteTransportBaseFields,
    })
    .strict();

export const mcpTransportSchema = z.discriminatedUnion('type', [
    mcpStdioTransportSchema,
    mcpSseTransportSchema,
    mcpHttpTransportSchema,
]);

export const mcpServerConfigSchema = z
    .object({
        id: z.string().min(1),
        name: z.string().optional(),
        enabled: z.boolean().optional(),
        transport: mcpTransportSchema,
    })
    .strict();

/**
 * 测试用配置：id 允许为空 / 缺失，用于客户端“新增前测试”。
 * 其余字段与 mcpServerConfigSchema 保持一致。
 */
export const mcpTestServerConfigSchema = z
    .object({
        ...mcpServerConfigSchema.shape,
        id: z.string().optional(),
    })
    .strict();

export type McpTransport = z.infer<typeof mcpTransportSchema>;
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
export type McpTestServerConfig = z.infer<typeof mcpTestServerConfigSchema>;

export const mcpToolInfoSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
});

export const mcpResourceInfoSchema = z.object({
    uri: z.string(),
    name: z.string().optional(),
});

export const mcpPromptInfoSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
});

/**
 * MCP server 在握手阶段自报的身份信息。
 *
 * 客户端在写入结果前会做一次规整：
 * - name 为空时依次回退到 version、传输协议名（保证非空）；
 * - version 为空时回退为 "unknown"。
 */
export const mcpServerInfoSchema = z.object({
    name: z.string().min(1),
    version: z.string().min(1),
    title: z.string().optional(),
});

export const mcpConnectionTestSuccessSchema = z.object({
    ok: z.literal(true),
    latencyMs: z.number().nonnegative(),
    serverInfo: mcpServerInfoSchema,
    protocolVersion: z.string().optional(),
    tools: z.array(mcpToolInfoSchema),
    resources: z.array(mcpResourceInfoSchema).optional(),
    prompts: z.array(mcpPromptInfoSchema).optional(),
});

export const mcpConnectionTestFailureSchema = z.object({
    ok: z.literal(false),
    latencyMs: z.number().nonnegative(),
    tools: z.array(mcpToolInfoSchema),
    error: z.string().min(1),
});

export const mcpConnectionTestResultSchema = z.discriminatedUnion('ok', [
    mcpConnectionTestSuccessSchema,
    mcpConnectionTestFailureSchema,
]);

export type McpServerInfo = z.infer<typeof mcpServerInfoSchema>;
export type McpConnectionTestSuccess = z.infer<
    typeof mcpConnectionTestSuccessSchema
>;
export type McpConnectionTestFailure = z.infer<
    typeof mcpConnectionTestFailureSchema
>;
export type McpConnectionTestResult = z.infer<
    typeof mcpConnectionTestResultSchema
>;

export type McpToolInfo = z.infer<typeof mcpToolInfoSchema>;
export type McpResourceInfo = z.infer<typeof mcpResourceInfoSchema>;
export type McpPromptInfo = z.infer<typeof mcpPromptInfoSchema>;


// ─────────────────────────────────────────────────────────────
// 运行时状态广播（主进程 → 渲染进程）
// ─────────────────────────────────────────────────────────────
//
// 设计原则：
//   - 全量快照（不搞增量补丁）—— 客户端拿到 payload 直接覆盖渲染；
//     广播有丢失可能（renderer 未就绪 / 事件过快），全量快照使
//     "任意一条消息都可以完整重建 UI"，无需客户端维护 diff 状态；
//   - 数值字段都以 “服务 / 连接 / 进程” 三个维度暴露，
//     对应状态条上的三个计数；
//   - timestamp 供客户端去重 / 排序，业务不需要用。

/**
 * 单个 MCP server 的运行时快照（供状态条 / 详情面板使用）。
 */
export const mcpServiceInfoSchema = z.object({
    /** 服务标识（= config.id）。 */
    serverId: z.string(),
    /** 展示名（可能缺省；UI 用 `name ?? serverId` 兜底）。 */
    name: z.string().optional(),
    transport: z.enum(['http', 'sse', 'stdio']),
    /** 是否在配置中处于启用状态（`enabled !== false`）。 */
    enabled: z.boolean(),
    /** 当前是否有一个活跃的连接（state === "ready"）。 */
    connected: z.boolean(),
    /**
     * 该 server 的连接是否占用一个本机进程：
     *   - stdio：占用（MCP 服务端进程本身）；
     *   - http/sse + prerequisiteCommand：占用（前置进程）；
     *   - http/sse 无前置：不占用（纯远程网络）。
     * 仅当 `connected === true` 时该项对“运行进程数”有贡献。
     */
    usesLocalProcess: z.boolean(),
});

export type McpServiceInfo = z.infer<typeof mcpServiceInfoSchema>;

/**
 * 聚合统计。字段命名即为状态条上的展示量。
 */
export const mcpServiceStatsSchema = z.object({
    /** 配置中登记的 server 总数（含 disabled）。 */
    totalServers: z.number().int().nonnegative(),
    /** 启用中的 server 数（`enabled !== false`）。 */
    enabledServers: z.number().int().nonnegative(),
    /** 当前有活跃连接的 server 数。 */
    connectedServers: z.number().int().nonnegative(),
    /** 当前占用本机进程的连接数（stdio / 有前置命令）。 */
    localProcessCount: z.number().int().nonnegative(),
    /** 每个 server 的运行时快照；与 `totalServers` 同序。 */
    servers: z.array(mcpServiceInfoSchema),
});

export type McpServiceStats = z.infer<typeof mcpServiceStatsSchema>;

/**
 * 广播事件类型：
 *   - connected      某个 server 刚建立连接；
 *   - disconnected   某个 server 的连接被关闭（idle / 配置变更 / 退出）；
 *   - config-changed 配置发生变更（新增 / 删除 / 启用 / 禁用 / 修改）。
 *
 * 客户端可以忽略 kind 直接使用 stats 全量刷新；kind 仅用于日志 / 精细提示。
 */
export type McpServiceEventKind =
    | 'connected'
    | 'disconnected'
    | 'config-changed';

/**
 * `mcp-service` 广播事件 payload。客户端监听示例见文档。
 */
export interface McpServiceBroadcastPayload {
    kind: McpServiceEventKind;
    /** 与本次 kind 相关的 serverId（若适用）。 */
    serverId?: string;
    stats: McpServiceStats;
    /** 事件发生时刻（epoch ms）。 */
    timestamp: number;
}

// ─────────────────────────────────────────────────────────────
// 前置进程池运行时广播（主进程 → 渲染进程）
// ─────────────────────────────────────────────────────────────
//
// 与 `mcp-service` 的关系：
//   - `mcp-service` 描述「谁在用 MCP」（连接维度）；
//   - `mcp-process` 描述「本机跑了几个前置进程」（进程维度）。
//
// 两者独立广播、结构对称；客户端可以并行订阅：
//   - 只关心连接 → 监听 `mcp-service` + `mcpRoute.getServiceStats()`；
//   - 关心实际进程 / PID → 监听 `mcp-process` + `mcpRoute.getProcessStats()`。
//
// 为什么不用事件中心统一推送：
//   - 全量快照（非增量）保证客户端无论收到哪条都能完整重建 UI；
//   - 分频广播允许两池各自按需调度，互不影响；
//   - 失败隔离：一个 channel 的异常不影响另一个。

/**
 * 单个前置命令的运行快照。
 */
export const mcpProcessCommandInfoSchema = z.object({
    /** 完整的前置命令字符串（shell）。用作进程池的 key。 */
    command: z.string(),
    /**
     * 进程池的复合 key（`command + env 指纹`）。
     *
     * 设计动机：两个不同 MCP server 可能**共享**同一 `command`（比如都跑
     * `npx proxy`），但 env 不同（不同 API key、不同端口）。此时**不能**
     * 共享进程；池层用 `command + stableStringify(env)` 作为真实索引。
     *
     * 对客户端：`command` 仍用作人类可读展示；`key` 用作稳定 id（同
     * `command` 不同 `key` 视为两个独立进程）。
     */
    key: z.string(),
    /** 进程是否仍在运行（`!exited`）。 */
    running: z.boolean(),
    /** 进程 PID；进程尚未成功启动 / 已退出时为 undefined。 */
    pid: z.number().int().positive().optional(),
    /**
     * 当前被多少个 MCP 连接引用。
     * - >0：正在被使用，不会被 idle 超时关闭；
     * - =0：进入 idle 计时（若计时器已到期会被终止）。
     */
    refCount: z.number().int().nonnegative(),
});

export type McpProcessCommandInfo = z.infer<
    typeof mcpProcessCommandInfoSchema
>;

/**
 * 前置进程池聚合统计。
 */
export const mcpProcessPoolStatsSchema = z.object({
    /** 池中登记的命令数（含 idle 中、等待关闭的）。 */
    totalCommands: z.number().int().nonnegative(),
    /** 实际存活的进程数。 */
    runningProcesses: z.number().int().nonnegative(),
    /** 被至少一个连接引用的进程数（refCount > 0）。 */
    referencedProcesses: z.number().int().nonnegative(),
    /** 每个命令的详细信息；遍历顺序为插入顺序。 */
    commands: z.array(mcpProcessCommandInfoSchema),
});

export type McpProcessPoolStats = z.infer<typeof mcpProcessPoolStatsSchema>;

/**
 * `mcp-process` 广播事件类型。
 *
 * - started：进程刚被 spawn，即将投入连接建立流程；
 * - exited：进程已退出（含自然退出 / 崩溃 / idle 终止 / close()）。
 *
 * 客户端可以忽略 kind 直接使用 stats 全量刷新；kind 仅用于日志 / 精细提示。
 */
export type McpProcessEventKind = "started" | "exited";

/**
 * `mcp-process` 广播事件 payload。
 *
 * 字段语义与 `McpServiceBroadcastPayload` 对齐：
 *   - 全量 stats：客户端收到后直接覆盖渲染；
 *   - command / key / pid：用于「本次事件的主角」定位（可选精细提示）；
 *   - timestamp：供去重 / 排序。
 */
export interface McpProcessBroadcastPayload {
    kind: McpProcessEventKind;
    /** 与本次 kind 相关的完整前置命令字符串。 */
    command: string;
    /** 与本次 kind 相关的复合 key（`command + env 指纹`）。 */
    key: string;
    /** 与本次 kind 相关的进程 PID（started 时通常有）。 */
    pid?: number;
    stats: McpProcessPoolStats;
    /** 事件发生时刻（epoch ms）。 */
    timestamp: number;
}
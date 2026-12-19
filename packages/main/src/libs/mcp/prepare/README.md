# MCP 前置准备（prepare）

针对特定 `serverId` 的「交互式前置动作」，在 `ensure` 构建好配置、写入
`configService` 之后、`upsertServer` / 首次连接之前执行。当前承载
`weixin-mcp` 的扫码登录。

## 什么时候会触发

`ensureMcpServer` 在「catalog → 配置构建完成」之后调用
`prepareMcpServer(serverId, { prj, reason })`：

- 该 `serverId` **没有**注册策略 → no-op；
- 有策略 → 策略自行判断「是否已就绪」，未就绪才进入交互；
- 策略抛错 → `ensure` 向上抛出（视为配置未就绪）。

## 现有策略

| serverId     | 行为                                                                 |
| ------------ | -------------------------------------------------------------------- |
| `weixin-mcp` | 检查 `~/.weixin-mcp/accounts/*.json`；无则以 `weixin-login` 扫码登录 |

### weixin-mcp 流程

1. `fg` 检查 `~/.weixin-mcp/accounts/*.json`，存在即跳过；
2. 否则用 `appLife.packages` 解析 `weixin-login` 可执行文件，
   `buildPrerequisiteEnv()` 作为 env 启动它；
3. 流式读取 stdout/stderr，提取终端二维码块（由 `▄/█/▀` 等半块字符的
   连续行组成），以 `qr` 事件推给 UI；
4. 发 `need-confirm`，等待用户确认：
   - 取消 → 终止子进程并抛错；
   - 确认 → 继续等待进程退出（或账号文件出现），最长
     `LOGIN_WAIT_TIMEOUT_MS`（5 分钟）；
5. 成功后账号文件已就绪，正常进入后续 `ensure` 流程。

## 事件与渲染

策略只 `sink.emit(event)`，默认 sink（`sink.ts`）做两件事：
落主进程日志 + `broadcast({ name: "mcp-prepare", payload: event })`。

事件种类（`McpPreparationEvent`）：

- `status` — 纯文本进度；
- `qr` — 二维码（`text` 为代码块可读的终端原文；`imageDataUrl` 预留）；
- `need-confirm` — 需要 UI 弹确认；
- `done` — 结束（成功/失败）。

渲染端订阅 `mcp-prepare` 通道即可；未知 `type` 应忽略以保持兼容。

## 扩展一个新策略

1. 新建 `./<id>.ts`，导出实现 `McpPreparationStrategy` 的对象；
2. 在 `index.ts` 的 `STRATEGIES` 里登记一行。

约定：

- `prepare` 必须幂等、自行清理子进程 / 定时器（`finally`）；
- 不静态 import `connection.ts` / `tooldb` / `store`（需要时动态 import）；
- 不负责写入 config / tooldb，那些仍由 `ensure.ts` 完成。

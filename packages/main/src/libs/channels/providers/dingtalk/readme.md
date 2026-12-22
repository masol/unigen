# Channels 子系统开发指南

## 三层状态语义（核心，勿混淆）

| 字段       | 语义                       | 位置                 | 持久化 |
| ---------- | -------------------------- | -------------------- | ------ |
| `linked`   | 曾经完成过关联（凭据落盘） | `ChannelConfig`      | ✓      |
| `loggedIn` | 当前会话存活               | `ChannelRuntimeInfo` | ✗      |
| `agentDir` | 绑定的项目 / agent         | `ChannelConfig`      | ✓      |

## 生命周期判据

```
eligible = linked && agentDir.trim().length > 0
```

- `eligible` → 通道应处于 `running`
- 否则 → 应处于 `stopped`

**客户端无「手动启/停」入口**。所有启停由 `ChannelManager.reconcile(type)` 自动收敛
（幂等、可从任意状态调用）。

以下变更后**必须**显式调用 `reconcile(type)`：

- `orpc.setAgentDir`（agentDir 变或清空）
- `orpc.cancelLogin`（用户取消扫码）
- `event` 收到 `login.state === 'authenticated'`（扫码成功）

## 重新关联（扫码）流程

1. 用户点「关联新账号」→ 打开 dialog
2. dialog 调 `qrLoginURL(type)`：
   - 主进程检测到 `running/starting` → **先裸 `stop`**（**不跟 `reconcile`**）
   - `ensureChannel(type)` → `getLoginQr()`：
     - `backupStorageBeforeRelogin`：备份 + 清空旧凭据 → 强制 SDK 走扫码
     - `start()` → `bot.run()` → onQrUrl → resolve URL
3. 用户取消 → `cancelLogin(type)`：`stop`（自动还原旧凭据）+ `reconcile`
4. 用户扫码成功 → `login.authenticated`：写 `linked=true` + `reconcile`
   - 已绑定 `agentDir` → 保持 `running`
   - 未绑定 `agentDir` → **自动 `stop`**（不允许无项目就跑）

## 关键禁忌

- **❌ 禁止从业务侧把 `linked` 写回 `false`**（除「显式解除关联」功能）
  - `login.state === 'expired'` 是运行期事件，**不改 `linked`**
- **❌ 不要把 `cancelLogin` 当「停止」用**：它内部 `stop + reconcile`；
  若配置 `eligible`，会立即把通道拉起来
- **❌ 不要在 `qrLoginURL` 里用 `reconcile` 做前置 stop**：同样会拉起
- **`start(type)` 内含 `isEligible` 检查**：不 eligible 时静默 return（不 throw）
- **`IChannel` 不感知 `linked / agentDir`**：状态由 `event` / `manager` 层决策

## 添加新通道（type）

1. `types/shared/channels.ts`：`CHANNEL_TYPES` 追加枚举值
2. `libs/channels/providers/<type>/channel.ts`：实现 `IChannel`
   - 必须实现 `start / stop / getRuntimeInfo / getLoginQr / send / handleCommand`
   - 事件经 `dispatchEvent` 上报；入站经 `dispatchMessage`
   - **不要**让 `IChannel` 内部感知 `linked / agentDir`
3. `libs/channels/providers/<type>/index.ts`：导出 `ChannelProvider`
4. `libs/channels/providers/index.ts`：`defaultProviders()` 追加
5. `libs/store/channels.schema.ts`：per-type schema 收紧枚举 + 改 `oneOf`
   （见文件头「迁移提醒」）
6. `renderer/.../channelsCatalog.ts`：加 UI 目录项

## 现有通道的差异点（供新通道实现参考）

| 通道      | 扫码流程                                                 | 消息接收                                       | 出站回复                          | 媒体          |
| --------- | -------------------------------------------------------- | ---------------------------------------------- | --------------------------------- | ------------- |
| WeChat    | `bot.run()` + onQrUrl 回调                               | bot.onMessage                                  | `bot.reply / bot.send`            | ✔             |
| LarkSuite | `lark.registerApp()` 单 Promise                          | WSClient 事件                                  | `im.message.reply`                | ✔             |
| DingTalk  | OAuth 2.0 Device Flow（手写 `init → begin → poll` 循环） | `dingtalk-stream` DWClient（TOPIC_ROBOT 回调） | `sessionWebhook` + `access_token` | ✘（暂不支持） |

钉钉补充说明：

- **每次扫码创建新应用**：钉钉 Device Flow 的 `init` 只接受 `source`，
  无 `appId` 类参数，无法像飞书 registerApp 那样做增量更新。
  用户"重新关联"会生成新应用，旧应用需在钉钉开发者后台清理。
- **sessionWebhook 一次性**：区别于飞书/微信可长期用 userId/chatId 回复，
  钉钉的 sessionWebhook 是每条入站消息独立生成且有 `sessionWebhookExpiredTime`；
  出站必须依附最近缓存的消息。
- **媒体暂不支持**：`sessionWebhook` 只接受 text/link/markdown/actionCard/feedCard；
  图片/文件必须走 robot API（需要 robotCode + openConversationId + media upload）。
  入站媒体消息暂不下载，仅生成占位文本（`[图片]` 等）。

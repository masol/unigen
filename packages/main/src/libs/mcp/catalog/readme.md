# MCP Catalog 配置指南

在 `<userData>/data/mcp_catalog/*.json`（用户可写）或
`<resources>/data/mcp_catalog/*.json`（发行内置）放一个 JSON 文件，
让 AI 通过 `ensureServer(id)` 一步完成"MCP 服务就绪"。

**合并规则**：同 `id` 时，userData 覆盖 resources。**文件名不参与 id 解析**。

---

## 一、基础字段

| 字段          | 必填   | 说明                                            |
| ------------- | ------ | ----------------------------------------------- |
| `id`          | ✅     | 全局唯一，`ensureServer` 使用的 key             |
| `name`        | ⬜     | 展示名；缺省回退 `id`                           |
| `description` | ⬜     | 展示描述                                        |
| `kind`        | ✅     | `"web"` 或 `"local"`                            |
| `platforms`   | ⬜     | Node.js 平台白名单；缺失 = 全平台               |
| `transport`   | 视情况 | 连接方式；`kind="web"` 必填                     |
| `auth`        | ⬜     | 凭证声明（web 顶层；local 在 `transport.auth`） |

## 二、三种形态

### 1. 纯远程 web（最简单）

```jsonc
{
  "id": "exa",
  "name": "Exa Search",
  "kind": "web",
  "transport": {
    "type": "http",
    "url": "https://mcp.exa.ai/mcp",
  },
}
```

`type`：`"http"` 或 `"sse"`（优先 http）。`url` 可省略 → 首次 ensure 弹窗问。

### 2. 远程 web + 凭证

```jsonc
{
  "id": "some-api",
  "kind": "web",
  "transport": {
    "type": "http",
    "url": "https://api.example.com/mcp",
  },
  "auth": {
    "kind": "apiKey",
    "headerName": "Authorization",
    "headerPrefix": "Bearer ",
    "acquireUrl": "https://example.com/keys",
    "description": "去 example.com 创建 API Key。",
    "placeholder": "sk-...",
  },
}
```

**`auth.kind: "apiKey"` 字段**：

| 字段           | 必填 | 说明                                     |
| -------------- | ---- | ---------------------------------------- |
| `headerName`   | ✅   | 装配 token 的 header，如 `Authorization` |
| `headerPrefix` | ⬜   | 前缀，含空格（如 `"Bearer "`）           |
| `acquireUrl`   | ✅   | 用户去取凭证的页面                       |
| `description`  | ✅   | 说明怎么拿                               |
| `placeholder`  | ⬜   | 输入框占位                               |

**`auth.kind: "oauth"` 字段**：

```jsonc
{
  "kind": "oauth",
  "issuer": "https://auth.example.com",
  "description": "打开授权页 → 复制 access token → 粘贴。",
}
```

| 字段           | 必填 | 说明                                          |
| -------------- | ---- | --------------------------------------------- |
| `issuer`       | ✅   | OAuth issuer URL（RFC 8414 / OIDC Discovery） |
| `acquireUrl`   | ⬜   | 缺省回退 `issuer`；UI 上的"去授权"按钮        |
| `headerName`   | ⬜   | 缺省 `Authorization`                          |
| `headerPrefix` | ⬜   | 缺省 `Bearer `                                |
| `description`  | ✅   | 说明怎么拿 token                              |

> **当前状态**：自动化 OAuth 授权流（浏览器授权 + 回调）**尚未实现**。
> `ensure` 时会弹窗请用户**手工粘贴 access token**，之后 tokenStore 命中不再弹。
> `transport.issuerUrl` 会被注入（client 层会因此拒绝实际连接——在 OAuth 流实现前，
> 该目录条目属于"能配但连不上"状态；请暂时通过 apiKey 形态提供等价能力）。

### 3. 本地二进制 + stdio（旧行为）

```jsonc
{
  "id": "my-tool",
  "kind": "local",
  "install": {
    "via": "manager",
    "manager": "npm",
    "package": "my-mcp-tool",
    "executable": "my-mcp-tool",
    "executableMap": { "win32": "my-mcp-tool.cmd" },
  },
  "argvTemplate": ["--verbose"],
}
```

**`install` 三形态**：

- `{ "via": "manager", "manager": "npm"|"uv", "package", "executable", "executableMap"? }`
  —— 最常用；直接声明安装信息，无需落盘 PackageSpec。
- `{ "via": "package", "packageId": "..." }` —— 复用现有 `PackageSpec`。
- `{ "via": "toolspec", "toolspecId": "..." }` —— 复用 `coderuntime` 引擎。

### 4. 本地二进制 + 暴露 HTTP/SSE（前置进程）

```jsonc
{
  "id": "my-sidecar",
  "kind": "local",
  "install": {
    "via": "manager",
    "manager": "npm",
    "package": "my-sidecar",
    "executable": "my-sidecar",
  },
  "argvTemplate": ["--port", "7788"],
  "transport": {
    "type": "http",
    "url": "http://127.0.0.1:7788/mcp",
  },
}
```

流程：安装 → 启动 `my-sidecar --port 7788`（作为前置进程）→ 连 `url`。
前置进程由 `PrerequisitePool` 管理（idle 5 分钟自动回收）。

### 5. 完全跳过安装（纯 web，用 `kind: "local"` 表达）

```jsonc
{
  "id": "no-install",
  "kind": "local",
  "transport": {
    "type": "http",
    "url": "https://mcp.example.com",
  },
}
```

**约束**：`install` 缺失时 `transport` **必须**存在且 `type` 为 `http`/`sse`，
否则 loader 拒绝（"stdio 无入口"）。`argvTemplate` 会被忽略。

## 三、动态 URL（每用户不同）

SaaS 常给每个用户分配专属 endpoint。此时**不要**写 `url`：

```jsonc
{
  "id": "per-user-service",
  "kind": "web",
  "transport": { "type": "http" },
  "auth": {
    "kind": "apiKey",
    "headerName": "Authorization",
    "headerPrefix": "Bearer ",
    "acquireUrl": "https://example.com/apikeys",
    "description": "登录后在控制台找到 endpoint 与 key。",
  },
}
```

首次 ensure 会**一次弹窗**同时收集 URL 与 API Key（避免两次弹窗）。
收集结果写入 `tokenStore`，下次命中不再弹窗。

**失败组合**：`url` 与 `auth` **都**缺失 → ensure 直接报错（无处可收集）。

## 四、常见问题

**Q: `argvTemplate` 里的参数含空格怎么办？**

- **stdio 模式**：`spawn(cmd, args)`，无需引号；
- **前置进程模式**（`transport.type` 为 http/sse）：`shell: true`，参数原样拼接。
  含空格的参数**自己加引号**：
  ```jsonc
  "argvTemplate": ["--path", "\"C:\\My Tools\\bin\""]
  ```

**Q: 平台差异化入口名怎么写？**

用 `install.executableMap`：`{ "win32": "foo.cmd", "linux": "foo" }`。
整个条目只支持某平台用 `platforms`。

**Q: 用户拒绝填凭证会怎样？**

- 点"取消" → 本次 ensure 抛错；
- 点"永不再问" → 写入 `##forbidden##`，**之后每次 ensure 都直接抛错**，
  不再弹窗（需用户主动清 tokenStore 才能解除）。

**Q: 连接失败如何排查？**

- 搜 `[MCP][catalog]`：条目是否被加载 / 校验 / 平台过滤；
- 搜 `[MCP] [<id>] 已连接`：是否连上；
- 搜 `[MCP-Ensure]`：ensure 侧现场快照（配置命中 / catalog 命中 / 权限拒绝 / 凭证收集结果）。

**Q: OAuth 目录条目怎么用于生产？**

当前自动化 OAuth 流**未实现**。`ensure` 能配好（含手工粘贴的 access token），
但 `client.ts` 检测到 `transport.issuerUrl` 时会主动拒绝连接，防止"看起来配好但连不上"。
在 OAuth 流实现前，**建议提供等价的 apiKey 形态**。

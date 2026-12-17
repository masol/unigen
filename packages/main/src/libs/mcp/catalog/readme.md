# MCP Catalog 配置指南

在 `<userData>/data/mcp_catalog/*.json`（用户可写）或
`<resources>/data/mcp_catalog/*.json`（发行内置）放一个 JSON 文件，
让 AI 通过 `ensureServer(id)` 一步完成"MCP 服务就绪"。

**合并规则**：同 `id` 时，userData 覆盖 resources。**文件名不参与 id 解析**。

**同步是增量的**（三层优化）：

1. 未变的 JSON 文件不读盘（靠 `mtime + size` 指纹判断）；
2. 只改 `transport` / `auth` / `install` / `argvTemplate` / `headers` /
   `env` 等字段时，**只更新元数据**（`name` / `description` 未变，不重算向量）；
3. 新增 / 删除 ID，或 `name` / `description` 变更时才触发 embedding 重算。

---

## 一、基础字段

| 字段          | 必填   | 说明                                            |
| ------------- | ------ | ----------------------------------------------- |
| `id`          | ✅     | 全局唯一，`ensureServer` 使用的 key             |
| `name`        | ⬜     | 展示名；缺省回退 `id`；空串 / 纯空白也回退 `id` |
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

#### 额外 headers

web transport 支持静态 `headers`，用于附加客户端标识、租户信息等：

```jsonc
{
  "id": "exa",
  "kind": "web",
  "transport": {
    "type": "http",
    "url": "https://mcp.exa.ai/mcp",
    "headers": {
      "X-Client": "unigen",
      "X-Tenant": "default",
    },
  },
}
```

**合并顺序**：先 `transport.headers`，后 auth 注入；同名 header 时 **auth 覆盖静态值**。

> `headers` / `env` / `authorizationParams` 的值类型宽容：
> 数字与布尔会按 `String(v)` 归一化为字符串
> （`"PORT": 7788`、`"enabled": true` 均合法）。

### 2. 远程 web + 凭证

```jsonc
{
  "id": "some-api",
  "kind": "web",
  "transport": {
    "type": "http",
    "url": "https://api.example.com/mcp",
    "headers": {
      "X-Client": "unigen",
    },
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
  "clientId": "mcp-client",
  "scopes": ["mcp.read", "mcp.write"],
  "resource": "https://api.example.com",
  "authorizationParams": { "prompt": "consent" },
  "description": "点击授权按钮完成登录，或手动粘贴 access token。",
}
```

| 字段                  | 必填 | 说明                                          |
| --------------------- | ---- | --------------------------------------------- |
| `issuer`              | ✅   | OAuth issuer URL（RFC 8414 / OIDC Discovery） |
| `acquireUrl`          | ⬜   | 缺省回退 `issuer`；UI 上的"去授权"按钮        |
| `headerName`          | ⬜   | 缺省 `Authorization`                          |
| `headerPrefix`        | ⬜   | 缺省 `Bearer `                                |
| `description`         | ✅   | 说明怎么拿 token                              |
| `clientId`            | ⬜   | OAuth client id；缺省由 UI / OAuth 库决定     |
| `scopes`              | ⬜   | OAuth scopes                                  |
| `resource`            | ⬜   | RFC 8707 resource / audience                  |
| `authorizationParams` | ⬜   | 额外 authorization query 参数                 |

> **当前行为**：
> catalog 只声明 OAuth 元信息；`ensure` 会把 `issuer / clientId / scopes /
resource / authorizationParams / acquireUrl` 传给 `askSecrets`。
> UI 侧使用已接入的 OAuth 库完成浏览器授权 + 回调 + token 交换，
> 并在结果中返回 `oauth.accessToken`。
> `ensure` 只把 access token 注入 header，不再写 `transport.issuerUrl`。
> 同时保留"手动粘贴 access token"作为高级兜底。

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

**`executable` 路径规则**（适用于 `executable` 与 `executableMap` 的值）：

- ✅ 允许相对路径，如 `bin/mcp-server-foo`、`node_modules/.bin/foo.cmd`
- ✅ 每段仅含字母 / 数字 / `.` / `_` / `+` / `-`，用 `/` 或 `\` 分隔
- ❌ 拒绝绝对路径（`/...`、`C:\...`、`~`）与 `.` / `..` 段（防路径穿越）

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
    "headers": {
      "X-Local-Client": "unigen",
    },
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

## 四、凭证收集对话框（askSecrets）

MCP 的凭证 / 连接信息收集统一走 `askSecrets`。客户端收到的是一个通用请求：

```ts
interface AskSecretsOptions {
  title: string;
  description: string;
  purpose?: string;
  links?: SecretLink[];
  fields?: SecretField[];
  oauth?: SecretOAuthRequest;
}
```

设计约定：

- **URL + API Key**：一个对话框内显示 1~2 个输入框；
- **OAuth**：同一个对话框内显示"授权登录"按钮；
- **手动 token**：OAuth 场景下作为高级折叠项，不强迫普通用户使用；
- **打开浏览器图标**：字段级 `help` 或全局 `links` 渲染为外链图标；
- **三态返回**：
  - `accepted`：`values` + 可选的 `oauth.accessToken`
  - `rejected`：本次取消
  - `forbidden`：写入 `##forbidden##`，后续不再弹窗

OAuth 成功时，ensure 优先使用 `result.oauth.accessToken`；
手动粘贴时使用 `result.values.token`。

## 五、常见问题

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
值同样遵循上面"`executable` 路径规则"（允许 `bin/foo` 这类相对路径）。

**Q: 用户拒绝填凭证会怎样？**

- 点"取消" → 本次 ensure 抛错；
- 点"永不再问" → 写入 `##forbidden##`，**之后每次 ensure 都直接抛错**，
  不再弹窗（需用户主动清 tokenStore 才能解除）。

**Q: 连接失败如何排查？**

- 搜 `[MCP][catalog]`：条目是否被加载 / 校验 / 平台过滤；
- 搜 `[MCP] [<id>] 已连接`：是否连上；
- 搜 `[MCP-Ensure]`：ensure 侧现场快照（配置命中 / catalog 命中 / 权限拒绝 / 凭证收集结果）。

**Q: OAuth 目录条目怎么用于生产？**

catalog 中声明 `auth.kind = "oauth"` 与 `issuer` 即可；可选提供
`clientId / scopes / resource / authorizationParams`。
ensure 会把这些信息交给 `askSecrets`，由 UI 侧已接入的 OAuth 库完成授权。
授权成功后 access token 会注入配置 header，连接流程与 API Key 形态一致。

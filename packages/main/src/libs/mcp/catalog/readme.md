# MCP Catalog 配置指南

在 `<userData>/data/mcp_catalog/*.json`（用户可写）或
`<resources>/data/mcp_catalog/*.json`（发行内置）放一个 JSON 文件，
让 AI 通过 `ensureServer(id)` 一步完成"MCP 服务就绪"。

**合并规则**：同 `id` 时，userData 覆盖 resources。**文件名不参与 id 解析**。

**同步是增量的**（三层优化）：

1. 未变的 JSON 文件不读盘（靠 `mtime + size` 指纹判断）；
2. 只改 `transport` / `auth` / `install` / `argvTemplate` / `headers` /
   `env` / `envMode` 等字段时，**只更新元数据**（`name` / `description` 未变，
   不重算向量）；
3. 新增 / 删除 ID，或 `name` / `description` 变更时才触发 embedding 重算。

---

## 一、基础字段

| 字段            | 必填   | 说明                                                                      |
| --------------- | ------ | ------------------------------------------------------------------------- |
| `id`            | ✅     | 全局唯一，`ensureServer` 使用的 key                                       |
| `name`          | ⬜     | 展示名；缺省回退 `id`；空串 / 纯空白也回退 `id`                           |
| `description`   | ⬜     | 展示描述                                                                  |
| `kind`          | ✅     | `"web"` 或 `"local"`                                                      |
| `platforms`     | ⬜     | Node.js 平台白名单；缺失 = 全平台                                         |
| `transport`     | 视情况 | 连接方式；`kind="web"` 必填                                               |
| `auth`          | ⬜     | 凭证声明（web 顶层；local 在 `transport.auth`）                           |
| `env`           | ⬜     | 传给 MCP 子进程的静态环境变量；**值可为占位符**（见第五节）               |
| `envMode`       | ⬜     | 子进程环境变量继承模式：`"inherit"`（**默认**）或 `"replace"`；详见第六节 |
| `projectScoped` | ⬜     | 是否按当前项目 cwd 隔离实例（默认 `false`）；详见第七节                   |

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
    // installArgs: [],   // ← 安装期额外参数（见下）
  },
  "argvTemplate": ["--verbose"],
}
```

**`executable` 路径规则**（适用于 `executable` 与 `executableMap` 的值）：

- ✅ 允许相对路径，如 `bin/mcp-server-foo`、`node_modules/.bin/foo.cmd`
- ✅ 每段仅含字母 / 数字 / `.` / `_` / `+` / `-`，用 `/` 或 `\` 分隔
- ❌ 拒绝绝对路径（`/...`、`C:\...`、`~`）与 `.` / `..` 段（防路径穿越）

**`install` 三形态**：

- `{ "via": "manager", "manager": "npm"|"uv", "package", "executable", "executableMap"?, "installArgs"? }`
  —— 最常用；直接声明安装信息，无需落盘 PackageSpec。
- `{ "via": "package", "packageId": "..." }` —— 复用现有 `PackageSpec`。
- `{ "via": "toolspec", "toolspecId": "..." }` —— 复用 `coderuntime` 引擎。

#### installArgs（安装期额外参数）

`installArgs` 是一组 `string[]`，作用于**包管理器本身的安装命令**，
而不是 server 可执行文件。它的位置如下：

- **uv**：`uv tool install --force <installArgs...> <package>`
- **npm**：`npm install -g --prefix <root> --no-audit --no-fund <installArgs...> <package>`

典型用途：

```jsonc
{
  "id": "cadquery-mcp",
  "kind": "local",
  "install": {
    "via": "manager",
    "manager": "uv",
    "package": "cadquery-mcp",
    "executable": "cadquery-mcp",
    "installArgs": ["--python", "3.12"],
  },
  "argvTemplate": [],
}
```

**为什么要 `--python 3.12`？**

cadquery-mcp 的核心依赖 `cadquery-ocp` 只有到 `cp312` 的预编译 wheel。
uv 默认用系统的 Python 3.15（`cp315`）解析依赖 → 直接抛
`no wheels with a matching Python ABI tag (cp315)`。
把 `--python 3.12` 放在 `installArgs` 里，uv 会用 Python 3.12 建 venv，
即可正常安装。

**`installArgs` 与 `argvTemplate` 的区别（非常容易混淆）**：

| 字段           | 生效时机   | 作用对象                                 | 典型值                                           |
| -------------- | ---------- | ---------------------------------------- | ------------------------------------------------ |
| `installArgs`  | **安装期** | `uv tool install` / `npm install`        | `["--python", "3.12"]`、`["--legacy-peer-deps"]` |
| `argvTemplate` | **运行期** | server 可执行文件本身 → `transport.args` | `["--verbose"]`、`["stdio"]`                     |

**放错的典型表现**：
把 `["--python", "3.12"]` 误写进 `argvTemplate` 时：

1. 安装阶段直接失败（uv 仍按系统默认 Python 解析依赖 → `No solution found`）；
2. 若侥幸安装成功，还会在连接期再报一次（多数 server 不认 `--python`）。

排查建议：搜日志 `[MCP][catalog] <id>: installArgs=`；
能出现 = JSON 写对了，问题在下游（uv / npm 命令本身）；不出现 = 检查
`installArgs` 位置是不是误写进 `argvTemplate`，或者被放进了错的
`install.via` 分支（只有 `manager` 分支才支持）。

**`env`（可选）**：传给 MCP 子进程的环境变量；值可为**占位符**
（`||<key>||`，详见第五节）。例：

```jsonc
{
  "id": "agent-browser",
  "kind": "local",
  "install": {
    "via": "manager",
    "manager": "npm",
    "package": "agent-browser",
    "executable": "agent-browser",
  },
  "argvTemplate": ["mcp"],
  "env": {
    "AGENT_BROWSER_EXECUTABLE_PATH": "||browser||",
  },
}
```

**`envMode`（可选，默认 `"inherit"`）**：详见第六节。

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
    // installArgs: [],   // ← 若需要，作用于 npm 安装命令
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

## 五、env 占位符（依赖解析 + 运行期 cwd 占位符）

某些包在「可用」之前需要额外的**前置依赖**（典型：`agent-browser` 需要
本机先有一个 Chrome 可执行文件）。这些依赖的**路径是动态的**（取决于
平台 / 用户环境 / 是否已安装过），不能写死在 catalog 里。

**方案**：catalog 的 `env` 值里支持**占位符**，分为两类：

### A. 依赖型占位符（ensure 期解析并持久化）

`||<key>||`，由 `PackageManager.#finalizeEnv` 调用 `DEPENDENCY_RESOLVERS[<key>]`
解析为真实路径，回写并持久化到 `_state.json`。

```jsonc
"env": {
  "MY_KEY": "||<key>||"
}
```

- **整值**匹配：值恰好是 `||小写key||`；`"prefix||browser||"` 不解析；
- `<key>`：小写字母开头，可含数字 / `_` / `-`；
- 目前**只支持一个 key**：`browser`；
- 正则的 canonical 定义在 `packages/main/src/libs/packages/env-placeholder.ts`
  （mcp / packages 两层共用一份，别处不得 copy）。

### B. 运行期 cwd 占位符（连接期替换，不持久化）

`||cwd||`。语义：表示**当前请求所属项目的 cwd**（由
`resolveMcpProjectCwd()` 解析：`project.path ?? configService().task_dir`）。
它**不在 ensure 期解析**——因为结果依赖"此刻属于哪个项目"，且必须能在
不同项目之间切换。

**生效条件**：

1. 该 server 的 catalog 条目声明 `projectScoped: true`；
2. 连接期（`mcp/connection.ts::#ensureEntry` → `#connectEntry`）解析到
   当前项目 cwd；
3. `||cwd||` 出现在：

   | 位置                                        | 替换方式                                         |
   | ------------------------------------------- | ------------------------------------------------ | --- | --- | --- | ---------------- |
   | `argvTemplate`（→ `transport.args`）        | 字符串内**所有** token 都替换（支持嵌入 `--root= |     | cwd |     | `）              |
   | `env`（→ `transport.env`）                  | 字符串内**所有** token 都替换（整值 `            |     | cwd |     | ` 或嵌入均生效） |
   | `transport.prerequisiteCommand`（http/sse） | 字符串内**所有** token 都替换                    |
   | `transport.env`（http/sse 前置进程 env）    | 字符串内**所有** token 都替换                    |

   只对 stdio 的 `transport.env` 与 http/sse 前置进程的 `transport.env` 替换
   —— 二者分别经过 `substituteStdioCwd` 与 `applyCwdToEnv` 处理。

**不满足上述条件时**（`projectScoped` 不为 true，或解析不到 cwd）：

- 占位符**原样透传**给子进程（不报错）；
- 如果 `projectScoped: true` 但 cwd 缺失，会通过 `notifyMcpWarning` 发一次
  toast 告警（连接池 60s 去重）；见第七节。

**`ensure.ts` 迁移路径的排除**：

- `hasPlaceholderEnvValue(env)` 会**排除** `||cwd||`（整值）；因此
  `ensure.ts` 的 `migrateEnvIfPlaceholder` 不会把它当成"未解析的依赖占位符"
  反复触发迁移。
- `PackageManager.#finalizeEnv` 在调用 `DEPENDENCY_RESOLVERS` 之前，对每个
  env 值先做 `isRuntimeCwdPlaceholderValue(value)` 检查；命中则跳过（不解析、
  不写 `envDeps`、不抛「未知依赖占位符」）。

**排查提示**：

- `||cwd||` 未替换到实际路径 → 检查 catalog：
  1. 是否设置了 `projectScoped: true`；
  2. 是否在连接期解析到了项目 cwd（`project.path` 或 `task_dir`）；
  3. 若 `projectScoped: true` 且 cwd 缺失 → 会看到 warning toast（见第七节）。
- `||cwd||` 出现在 `_state.json` 的 `spec.env` 里且是**渲染显示为占位符原文**
  → 正常现象：它是**运行期**占位符，`#finalizeEnv` 故意不解析、不持久化替换
  结果（不能按"当前项目"持久化，否则切项目后失效）。

### C. 两者共存

`env` 里可以**同时**有依赖型占位符与运行期 cwd 占位符：

```jsonc
"env": {
  "AGENT_BROWSER_EXECUTABLE_PATH": "||browser||",  // ensure 期 resolver 解析
  "SCULTA_MCP_ROOT": "||cwd||"                      // 连接期按项目 cwd 替换
}
```

- `||browser||` 在 `#finalizeEnv` 时被 `DEPENDENCY_RESOLVERS["browser"].resolve`
  解析 → 回写绝对路径 → 持久化；
- `||cwd||` 被 `isRuntimeCwdPlaceholderValue` 排除 → 保持原样 → 在
  `#connectEntry` 里按当前项目 cwd 替换（`applyCwdToEnv`）。

结果（`projectScoped: true`，当前 cwd = `/proj/a`，浏览器解析 `/path/to/chrome`）：

```jsonc
"env": {
  "AGENT_BROWSER_EXECUTABLE_PATH": "/path/to/chrome",
  "SCULTA_MCP_ROOT": "/proj/a"
}
```

## 六、env 继承模式（envMode）—— 默认 `"inherit"`

`catalog` 中 `env` 字段的语义取决于 `envMode`，**默认 `"inherit"`**。

### 为什么需要它

Node.js `child_process.spawn(cmd, args, { env })` 的 `env` 是**替换**语义
（不是 merge）：只要传了 `env`，子进程环境里就**只有** env 对象里的键。
`@ai-sdk/mcp` 的 `StdioMCPTransport` 与 `PrerequisitePool` 都把
`transport.env` 直接透给 spawn —— 于是：

> 一给 catalog 加任意一个 env 键（比如 agent-browser 的
> `AGENT_BROWSER_EXECUTABLE_PATH`），子进程的 `DISPLAY` /
> `WAYLAND_DISPLAY` / `XDG_RUNTIME_DIR` / `PATH` / `HOME` /
> `LD_LIBRARY_PATH` / `LANG` 就全部丢了。

跨平台表现：

| 平台        | 丢失的关键变量                                  | 表现                                  |
| ----------- | ----------------------------------------------- | ------------------------------------- |
| WSL / Linux | `DISPLAY`、`WAYLAND_DISPLAY`、`XDG_RUNTIME_DIR` | GUI / headful 起不来 → 只能 headless  |
| Windows     | `SystemRoot`、`USERPROFILE`、`PATHEXT`、`PATH`  | 可能直接 spawn 失败 / 找不到 node/npx |
| macOS       | `PATH`、`HOME`、`TMPDIR`、`DYLD_*`              | 工具链找不到                          |

前几轮实现里 `envMode` 的默认是 `"replace"`（向后兼容）；**本轮反转为
`"inherit"`**，让"我在默认环境上给子进程加一个 env 键"这个直觉正确的行为
成为默认。

### 两种模式

| 值          | 语义                                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `"inherit"` | **默认**。`env` 为空 → 走 spawn 默认继承（等价于"什么都不传"）；否则 `{...process.env, ...env}`（`env` 覆盖同名键） |
| `"replace"` | 显式 opt-in。只用 `env` 字段（旧行为，干净环境）                                                                    |

**你的 JSON 里不写 `envMode` = 走 `"inherit"`**：

```jsonc
{
  "id": "agent-browser",
  "kind": "local",
  "install": { "via": "manager", "manager": "npm", "package": "agent-browser", "executable": "agent-browser" },
  "argvTemplate": ["mcp"],
  "env": {
    "AGENT_BROWSER_EXECUTABLE_PATH": "||browser||",
  },
  // envMode 省略 → 默认 inherit → 保留 DISPLAY/PATH/HOME/... → head 模式可用
}
```

故意要干净环境（安全隔离 / 复现某问题等）：

```jsonc
{
  "id": "strict-sandbox",
  "kind": "local",
  "envMode": "replace",
  "install": { "via": "package", "packageId": "my-sandbox" },
  "argvTemplate": ["mcp"],
  "env": { "PATH": "/usr/local/bin:/usr/bin:/bin" },
}
```

### 生效机制

- **类型层**：`envMode?: "replace" | "inherit"`（optional —— 用户 JSON 里可以不写）。
- **loader 层**（`catalog/loader.ts`）：`z.enum(["replace","inherit"]).default("inherit")`
  → 从 JSON 读出的 entry 运行时**一定**有值（`"inherit"` 或 `"replace"`）。
- **ensure 层**（`ensure.ts::applyEnvMode`）：`entry.envMode ?? "inherit"` 兜底
  （兼容从 LanceDB 读出的**旧行**，字段引入之前写入的 payload 里没有 envMode）。
- **真正 merge 的时机**：`buildLocalConfig` / `buildLocalWithHttpTransport` 调用
  `applyEnvMode(entry, effectiveEnv)`；结果直接写进 `transport.env` —— 之后
  `StdioMCPTransport` / `PrerequisitePool` 按 raw 透传（不二次改写）。
- **前置进程也一样**：`buildPrerequisiteEnv` 的最小透传集合不含
  `DISPLAY` / `WAYLAND_DISPLAY`，但 `envMode="inherit"` 时 merge 结果会作为
  `transport.env` 传入 `PrerequisitePool.acquire(cmd, env)`，
  `buildPrerequisiteEnv` 是 **override** 语义（用户 env 覆盖最小集合），
  `DISPLAY` 因此能到前置进程。GUI 前置进程靠这条路拿显示环境。

### 排查 GUI 起不来 / 只能 headless

按顺序：

1. **确认 `envMode` 是 `"inherit"`（或省略）** —— 你的 catalog JSON。
2. **确认 save → 生效**：`ensureServer` 的 `existing` 分支**不会**重跑
   `buildLocalConfig`。若你之前已经在 config 里存过 provider、这次只是改了
   catalog 的 `envMode`，需要**删掉旧 provider 重新 ensure 一次**（或手动
   清掉 `mcpServers` 里那条 `transport.env` 只含 userEnv 的 config，让其
   下次 upsert 时被覆盖）。
3. **看日志**：`[MCP] [<id>] stdio 启动: command=... args=... envKeys=[...]`：
   - 只看到 `AGENT_BROWSER_EXECUTABLE_PATH` → 说明还是 `"replace"`，或
     被 `envMode` 默认值没生效（检查 catalog JSON 是否校验通过、是否 sync 到
     LanceDB）；
   - 看到包含 `DISPLAY / WAYLAND_DISPLAY / PATH / HOME / ...` → inherit 生效。
4. **WSL 特例**：Electron 主进程如果跑在 Windows 原生侧、agent-browser 子
   进程在 WSL 侧，`process.env` 里**没有** `DISPLAY` / `WAYLAND_DISPLAY`。
   必须在 catalog 的 `env` 里显式追加（WSLg 默认值）：

   ```jsonc
   "env": {
     "AGENT_BROWSER_EXECUTABLE_PATH": "||browser||",
     "DISPLAY": ":0",
     "WAYLAND_DISPLAY": "wayland-0",
     "XDG_RUNTIME_DIR": "/mnt/wslg/runtime-dir"
   }
   ```

   若 Electron 直接跑在 WSL 里（Linux 侧），`process.env` 本来就带 `DISPLAY`，
   `envMode: "inherit"`（默认）一步到位、不用额外写。

### 与 `||browser||` 占位符的合并

`env` 字段有两个独立维度，**互不冲突、叠加**：

- **值侧**：`AGENT_BROWSER_EXECUTABLE_PATH: "||browser||"` → ensure 期由
  `#finalizeEnv` 解析为真实 Chrome 路径（详见第五节）；
- **键侧（envMode）**：决定子进程 env 除了这一项还保留什么（默认
  `"inherit"` → 保留整份 `process.env`）。

两者最终生成的 `transport.env` 示例（`"inherit"`）：

```jsonc
{
  // ...整份 process.env...
  "DISPLAY": ":0",
  "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  "HOME": "/root",
  "AGENT_BROWSER_EXECUTABLE_PATH": "/root/.cache/ms-playwright/chromium-1234/chrome-linux/chrome",
  // ...整份 process.env 其余项...
}
```

`"replace"` 时的 `transport.env`：

```jsonc
{
  "AGENT_BROWSER_EXECUTABLE_PATH": "/root/.cache/ms-playwright/chromium-1234/chrome-linux/chrome",
}
```

## 七、projectScoped（按项目 cwd 隔离实例）

`kind: "local"` 的 catalog 条目可以声明 `projectScoped: true`（**默认 `false`**）。
语义是"同一个 server 在不同项目下启动**独立实例**，各用各的项目 cwd"。

### 触发流程（连接层）

`mcp/route.ts` 向连接池注入 `projectScopedResolver`：
`getCatalogEntry(serverId)?.kind === "local" && projectScoped === true`。
连接池 `#ensureEntry` 时：

1. `resolveMcpProjectCwd()` → `project.path ?? configService().task_dir`；
2. **实例 key 加入 cwd** → `serverId@cwd`（cwd 缺失时 `serverId@(no-cwd)`）；
   不同 cwd 各自独立连接 / 实例；
3. `#connectEntry` 里把 `||cwd||` 替换为 cwd（args / env / prerequisiteCommand /
   prerequisite env，详见第五节 B）；
4. `effectiveCwd` 传给 stdio spawn（作为 `transport.cwd`）与前置进程
   `PrerequisitePool.acquire(cmd, env, cwd)`；**覆盖** catalog 里静态 `cwd`；
5. **cwd 缺失时**：不打断执行，但通过 `notifyMcpWarning` 发一次 toast 告警
   （60s 去重）；实例 key 退化为 `serverId@(no-cwd)`，占位符原样透传。

### 示例：需要按打开的项目工作的本地 MCP

```jsonc
{
  "id": "sculta",
  "name": "sculta-mcp",
  "description": "...",
  "kind": "local",
  "projectScoped": true,
  "install": {
    "via": "manager",
    "manager": "npm",
    "package": "sculta-3d",
    "executable": "sculta-mcp",
  },
  "argvTemplate": ["--root", "||cwd||"],
  "envMode": "inherit",
  "env": {
    "SCULTA_MCP_ROOT": "||cwd||",
  },
}
```

行为：

- 每个打开的**项目**（`project.path` 或 `task_dir`）有一条独立连接 / 子进程；
- 该 server 启动时：
  - 命令：`sculta-mcp --root /path/to/project`（argv 里 `||cwd||` → cwd）；
  - env：`SCULTA_MCP_ROOT=/path/to/project`（env 里 `||cwd||` → cwd）；
  - 进程 cwd：`/path/to/project`（`projectScoped` 覆盖）；
- 切换项目 → 另起实例（`sculta@/path/to/projectB`），不共用连接；
- 项目路径找不到 → warning toast + 实例 key `sculta@(no-cwd)`，占位符不替换。

### 与 ensure / tooldb 的关系

- **ensure 层**（`mcp/ensure.ts`）把 `argvTemplate` 原样写入 `transport.args`
  —— **不给** `||cwd||` 替换（因为要在连接层按"当前项目"替换，而不是按
  "安装/首次配置时"的那个项目替换并持久化）；
- **tooldb 侧**只存工具描述（元数据），与 cwd 无关；连接层按实例 key
  区分连接；多个实例的 descriptors 在连接池内部各自维护，且
  `configFingerprint` 相同（都是同一份 cfg），与 cwd 无关。

### 排查 cwd 相关

- **`||cwd||` 没被替换**：检查 `projectScoped: true` 是否生效
  （`getCatalogEntry(serverId)?.projectScoped === true`），以及此刻是否解析到
  项目 cwd；
- **每次切项目都新起一个进程** —— 符合设计；若想复用，去掉 `projectScoped`；
- **实例 key `xxx@(no-cwd)`** —— 说明此刻拿不到 `project.path` 与
  `task_dir`；检查打开的项目 / 配置。

## 八、常见问题

**Q: `envMode` 要写在 `install` 内还是外？**

写在 **server 顶层**（与 `id` / `kind` 同级），不是 `install` 内。`install`
内的 `envMode` 会被 zod `.object()` 默认 strip 吞掉并失去效果；loader 会
`checkMisplacedInInstall` 打 warn（`install 内出现非法的顶层字段
[envMode]`）。同样的规则也适用于 `argvTemplate` / `env` / `cwd` /
`transport` / `platforms` / `name` / `description` / `projectScoped`。

**Q: `installArgs` 是写给谁的？跟 `argvTemplate` 有什么不同？**

- `installArgs` 是写给**包管理器**的 —— 只有 `via: "manager"` 分支支持；
  值会按原样拼进 `uv tool install --force ...` 或
  `npm install -g ... --prefix <root> ...`；它**不影响** server 可执行文件；
- `argvTemplate` 是写给 **server 可执行文件**的 —— 最终放进
  `McpServerConfig.transport.args`；
- 若你写 `--python 3.12` 到 `argvTemplate` 里（误放），会看到：
  1. 安装阶段照旧失败（uv 仍按系统默认 Python 3.15 解析 → `No solution found`）；
  2. 侥幸成功也可能在连接期报错（`--python` 通常不被 server 自己识别）；
- 判断是否写对了地方：搜日志 `[MCP][catalog] <id>: installArgs=`；
  - 出现 → JSON 被 loader 正确接受；
  - 不出现 → 检查是不是把参数写进 `argvTemplate`，或者放进了错的
    `install.via` 分支（只有 `manager` 分支支持）。

**Q: cadquery-mcp 报 `no wheels with a matching Python ABI tag (cp315)` 怎么办？**

这是 `cadquery-ocp` 没有 `cp315` 的 wheel 导致的。解法：在 `install.installArgs`
里指定 Python 3.12：

```jsonc
{
  "install": {
    "via": "manager",
    "manager": "uv",
    "package": "cadquery-mcp",
    "executable": "cadquery-mcp",
    "installArgs": ["--python", "3.12"],
  },
}
```

**不要**写到 `argvTemplate` 里 —— 那只影响运行期参数、安装阶段仍然跑系统
默认 Python。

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

**Q: `env` 里的 `||browser||` 一直没被替换？**

见「五、env 占位符」的排查提示。最常见两种情况：

- catalog 的 `install.via` 不是 `manager`（只有走 `ensureWithSpec` 才会触发
  安装期解析）；
- `ensureInlineManagedPackage` 没把 catalog 的 `env` 传进 `PackageSpec.env`
  （本仓库已修复，历史 catalog 请确认 `env` 字段正确）。

**Q: `||cwd||` 怎么用？跟 `||browser||` 有什么区别？**

- **`||browser||` 是依赖型占位符**：ensure 期解析一次 → 持久化到 `_state.json`
  → 后续所有连接都用这个路径（浏览器路径不随项目变化）；
- **`||cwd||` 是运行期 cwd 占位符**：连接期按**当前项目**的 cwd 替换 →
  不持久化（不能持久化，否则切项目后失效）；
- 两者可同时出现在 `env` 里，互不干扰。

**Q: 怎么给 agent-browser 这类需要浏览器的包配 env？**

```jsonc
{
  "id": "agent-browser",
  "kind": "local",
  "install": {
    "via": "manager",
    "manager": "npm",
    "package": "agent-browser",
    "executable": "agent-browser",
  },
  "argvTemplate": ["mcp"],
  "env": {
    "AGENT_BROWSER_EXECUTABLE_PATH": "||browser||",
  },
  // envMode 省略 → 默认 inherit → 保留 DISPLAY / PATH / HOME / ...
}
```

首次 ensure 会下载浏览器并把 `AGENT_BROWSER_EXECUTABLE_PATH` 替换为
真实路径，写进 MCP config 和 `_state.json`；之后每次启动都自动命中，不再
下载。浏览器若被删，下次 ensure 会自愈重解析。

**Q: 怎么给"按项目工作"的本地 MCP 配 env / argv？**

```jsonc
{
  "id": "sculta",
  "kind": "local",
  "projectScoped": true,
  "install": { "via": "manager", "manager": "npm", "package": "sculta-3d", "executable": "sculta-mcp" },
  "argvTemplate": ["--root", "||cwd||"],
  "envMode": "inherit",
  "env": { "SCULTA_MCP_ROOT": "||cwd||" },
}
```

- `||cwd||` 在连接期替换为当前项目 cwd（`project.path ?? task_dir`）；
- 每个项目起一个独立子进程（实例 key `sculta@<cwd>`）；
- 缺 cwd 时 → warning toast；占位符保持原样（不替换）。

**Q: agent-browser 报告浏览器启动失败 / 只能 headless？**

见「六、env 继承模式」的排查清单。最常见原因是：

- `envMode` 被写成 `"replace"`（或早期版本里默认是 `"replace"`），导致
  `DISPLAY` 等显示环境变量被丢弃；
- 之前已经落库的 `mcpServers` 配置不会重跑 `buildLocalConfig`；**删除该
  provider、重新 ensure 一次** 即可；
- WSL 场景下 Electron 主进程在 Windows 侧、子进程在 WSL 侧时，需手动在
  `env` 里显式追加 `DISPLAY` / `WAYLAND_DISPLAY` / `XDG_RUNTIME_DIR`。

**Q: 连接失败如何排查？**

- 搜 `[MCP][catalog]`：条目是否被加载 / 校验 / 平台过滤；
- 搜 `[MCP] [<id>] 已连接`：是否连上；
- 搜 `[MCP] [<id>] stdio 启动:`：最终发射给 StdioMCPTransport 的
  `command / args / envKeys / cwd`（只打 key 不打值）；
- 搜 `[MCP-Ensure]`：ensure 侧现场快照（配置命中 / catalog 命中 / 权限拒绝 / 凭证收集结果）；
- 搜 `[packages]` / `[packages:deps:*]`：包与依赖的安装 / 解析；
- 搜 `#finalizeEnv`：占位符解析的入口 / 完成 / 结果。

**Q: OAuth 目录条目怎么用于生产？**

catalog 中声明 `auth.kind = "oauth"` 与 `issuer` 即可；可选提供
`clientId / scopes / resource / authorizationParams`。
ensure 会把这些信息交给 `askSecrets`，由 UI 侧已接入的 OAuth 库完成授权。
授权成功后 access token 会注入配置 header，连接流程与 API Key 形态一致。

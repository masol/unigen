# 编写 Tool Spec（给 AI 的可执行工具）

> 本文档面向"由 AI 自动生成 JSON，并驱动安装/启用"的场景。
> 阅读后应能：生成合法的 spec → 通过 API 安装 → 启用 → AI 通过 MCP/工具库调用。

## 1. 一句话模型

一个工具 = 一份 JSON（`ToolSpec`）。它同时描述：

- **从哪装**（download / system detect）
- **装完以后可执行文件在哪**（`executables[]`）
- **版本怎么验**（`verify.argv`）
- **AI 怎么用**（`tools[]`：name / description / 参数 schema / 执行模板 / 输出形态）

安装 → `addToolspec(spec)`；启用 → `setRuntimeEnabled({ id, enabled: true })`。
启用成功后工具会自动注册进 `globalToolDB`，AI 即可调用。

## 2. 三个 API

```ts
// 安装（写入 <userData>/runtime/code/toolspecs/<id>.json，并刷新缓存）
await code.addToolspec({ spec });

// 启用 / 停用（启用时先做"来源可用性"校验，再异步安装 / 探测 / 注册）
await code.setRuntimeEnabled({ id, enabled: true });

// 卸载（删除 external JSON；停用 → 注销 → 删文件）
await code.removeToolspec({ id });
```

> 已存在的内建工具（`python` / `nodejs` / `aria2` / `ffmpeg` / `bash`）来自
> **programmatic spec**，不可删除；但可以用同 id 的 external JSON **覆盖**。
> 卸载 external 后自动回退到 programmatic。

**在你生成完 JSON 后，推荐把"可启用的外部工具"的 4 步清单交回给宿主：**

1. 调 `addToolspec({ spec })` → `{ ok: true }`
2. 调 `setRuntimeEnabled({ id: "<id>", enabled: true })`
3. 轮询 `listToolspecs()`，直到该行 `state.status ∈ { "ready", "failed" }`
4. `ready` 视为成功；`failed` 读 `state.error` 反馈给用户

## 3. 顶层结构

```jsonc
{
  "id": "jq", // 唯一 id；建议使用短小写字母名
  "name": "jq", // UI 显示名
  "kind": "utility", // "language" | "utility" | "sandbox"
  "tagline": "一行说明。", // UI 副标题
  "icon": "IconLetterJ", // 可选：tabler 图标名
  "badge": "JSON", // 可选：标题旁的小标签
  "approximateDownloadMB": 2, // 可选：首启预估下载量，UI 用
  "testSnippet": "jq --version", // UI"测试一下"用；应为**命令字符串**
  "install": {
    /* §4 */
  },
  "detect": {
    /* §5，system 策略必需 */
  },
  "verify": {
    /* §6 */
  },
  "tools": [
    /* §7，≥ 1 项 */
  ],
}
```

- `kind` 只影响 UI 分组；不影响运行时。
- `testSnippet` 是**给用户**看的验证命令；对 `system` / `direct-mode` 的
  工具而言跑完应当非零退出来表示失败。

## 4. install 结构

```jsonc
"install": {
  "strategy": "download",           // "download" | "system"
  "primaryExecutable": "jq",        // 引用 executables[].name
  "executables": [                  // ≥ 1 项
    {
      "name": "jq",
      "relativePath": {             // 平台键：win32-x64 / win32 / default
        "win32": "jq.exe",
        "default": "jq"
      },
      "locate": "none"              // 可选："none" | "fuzzy"
    }
  ],

  // 仅 strategy = "download" 需要：
  "baseUrls": {
    "official": ["https://example.com/dist"],
    "china":    ["https://mirror.example.cn/dist"]
  },
  "archivePath": {                  // baseUrl 之后的路径，按平台选择
    "win32-x64": "jq-1.7-win64.zip",
    "linux-x64": "jq-1.7-linux64.tar.gz"
  },
  "archiveExt": { "win32": "zip", "default": "tar.gz" },
  "expectedSha256":  { "win32-x64": "……", "default": "……" },   // 可选
  "stripPrefix":     { "win32-x64": "jq-1.7/", "default": "jq-1.7/" },
  "isGithubArchive": true,          // 可选：中国区走 GitHub 代理时打开
  "locate":       "none",           // 全局兜底模糊定位
  "allowSymlinks": { "win32": false, "default": true },
  "postExtract":  "none"            // 见 §4.3
}
```

### 4.1 `PlatformMap` 优先级

`<platform>-<arch>` → `<platform>` → `"default"`。

例：`{ "win32": "zip", "default": "tar.gz" }` 在 Windows 用 zip，其它平台 tar.gz。

### 4.2 只配一个可执行文件时的简写

老版本使用过 `executableRelativePath` 单值；**新 spec 请直接写 `executables[]`**。
loader 仍兼容旧写法，但不要在新代码使用。

### 4.3 `postExtract`（钩子）

| 值                        | 作用                               | 典型场景       |
| ------------------------- | ---------------------------------- | -------------- |
| `"none"`                  | 无                                 | 绝大多数工具   |
| `"nodejs-symlink-repair"` | 补 npm/npx/corepack 符号链接       | nodejs         |
| `"msys2-mirror"`          | 写国内 pacman 镜像 + `pacman -Syy` | bash (Windows) |
| `"uv-python-install"`     | 安装 Python interpreter（uv 场景） | python         |

> 这些钩子是**白名单枚举**，无法自定义新钩子。如果你的工具需要特殊后处理，
> 请选用"下载归档 + 系统探测"两种策略之一，并把必要步骤放到工具调用侧。

## 5. detect 结构（system 策略必需）

```jsonc
"detect": {
  "binaryNames": {
    "win32": ["jq.exe"],
    "default": ["jq"]
  },
  "extraDirs": ["~/.local/bin", "~/.cargo/bin"]  // 可选
}
```

命中后仍会执行 `verify.argv` 做二次确认；**不会**因为 PATH 里有同名文件
就误判为可用。

## 6. verify 结构

```jsonc
"verify": {
  "argv": ["--version"],       // 必填
  "timeoutMs": 15000,          // 可选
  "parser": "firstLine"        // 可选："firstLine" | "firstLineStderr"
                               //       | "stdout" | "stderr"
}
```

- 退出码 **必须为 0**；否则判失败。
- `parser` 决定从 stdout/stderr 里抽哪段作为 `version` 展示。

## 7. tools 结构

每个 tool = 一个独立注册到 `globalToolDB` 的 `ToolDefinition`。

```jsonc
{
  "name": "jq_query",
  "description": "对 JSON 文件执行 jq 查询。**优先使用本工具，而不是 run_bash。**",
  "inputSchema": {
    /* JSON Schema 子集，见 §8 */
  },
  "exec": {
    /* §9 */
  },
  "output": {
    /* §10 */
  },
}
```

**description 写法建议**：开头一句话说"是什么"，中段说"优先 / 不要用其它替代"，
末尾放"路径约定 / 超时建议 / 覆盖策略"等约束。模型对**中文约束式描述**吸收最好。

## 8. inputSchema（JSON Schema 子集）

支持：

- `type`：`object / array / string / number / integer / boolean / null`，
  也支持 `["string", "null"]` 数组（转为 union）；
- `properties / required`；
- `items / minItems / maxItems`；
- `minLength / maxLength / pattern`；
- `minimum / maximum`；
- `enum`；
- `default / description`；
- `additionalProperties: false` 会转成 `.strict()`；不写则 `.passthrough()`。

**不支持**：`$ref / allOf / oneOf / anyOf / format`。
遇到会被 warn 并按 `unknown` 处理 —— 不要用。

> 建议所有"用户自填命令 / 参数数组"的字段，都显式声明 `items: { type: "string" }`；
> `enum` 字段都带 `default`（减少模型编乱值）。

## 9. exec 结构

```jsonc
"exec": {
  "mode": "direct",              // "direct" | "inline-flag" | "stdin-temp"
  "binaryRef": "jq",             // 可选；缺省 primaryExecutable（见 §9.1）
  "argvTemplate": ["${input.filter}", "${input.path}"],
  "cwd": "project",              // "project" | "process"
  "env":  { "FOO": "bar" },      // 可选；工具级固定 env
  "stdin": "ignore",             // "ignore" | "inherit"
  "timeoutMs": 60000,            // 可选；默认 5 分钟
  "allowNoProject": false,       // 见 §9.2
  "envProvider": "none",         // "none" | "uv" | "python"

  // 仅 inline-flag 模式：
  "inlineFlag": "-e",
  // 仅 stdin-temp 模式：
  "tempSuffix": ".py"
}
```

### 9.1 三种 mode

| mode          | 说明                                                               | 典型工具                   |
| ------------- | ------------------------------------------------------------------ | -------------------------- |
| `direct`      | `argvTemplate` 直接执行；无 code 展开                              | bash / ffmpeg / aria2 / jq |
| `inline-flag` | 把 `input.code` 作为 `${code}` 插到 argv（配 `inlineFlag`）        | （保留给未来用）           |
| `stdin-temp`  | 把 `input.code` 写到临时文件，`${script}` 展开为该路径；运行后删除 | python / nodejs            |

`stdin-temp` 模式同时接受 `script_path`（不写临时文件，直接用项目内文件）。
用户传了 `script_path` 就 **优先用它**；只有传 `code` 才写临时文件。

### 9.2 `allowNoProject` 语义

| 值              | 无项目时……   | 适用场景                                               |
| --------------- | ------------ | ------------------------------------------------------ |
| `false`（默认） | **允许**执行 | `jq --version` / `ffmpeg -version` / `bash -lc echo 1` |
| `true`          | **拒绝**执行 | 需要写临时脚本 / 读项目脚本 / 装依赖                   |

注意：`allowNoProject === true` 时，如果用户同时提供了 `script_path` 或
`dependencies`，即使 `code` 为空也会**拒绝**（防止把副作用打到主进程 cwd）。

### 9.3 `binaryRef`

当一个 spec 声明了多个 `executables[]` 时，用 `binaryRef` 选具体哪个。
用于 ffmpeg → ffprobe 之类的"一 spec 多 exe"。`argvTemplate` 里不要写
`${exe}`（避免重复）；`binaryRef` 已经是 execa 的 `argv[0]`。

### 9.4 `envProvider`

| 值                  | 作用                                                                               |
| ------------------- | ---------------------------------------------------------------------------------- |
| `"none"`（默认）    | 不注入额外环境变量                                                                 |
| `"uv"` / `"python"` | 注入 `UV_INSTALL_DIR / UV_PYTHON_INSTALL_DIR / UV_CACHE_DIR`；`isChina` 时再加镜像 |

固定 env 用 `exec.env`；用户级 env 由调用方通过 `input.env` 传入。

## 10. output 结构

```jsonc
"output": {
  "report": "default",   // "default" | "utility" | "simple"
  "shape":  { /* JSON Schema；缺省时用宽松结构 */ }
}
```

- `default`：`stdout` / `stderr` 分段 + 元信息（适合编程语言执行）；
- `utility`：`default` 基础上附加 `output_path / output_size`（对"生成了文件"的工具）；
- `simple`：只取 `stdout`（`jq` / `ffprobe` 这种结果就是输出的）。

## 11. argv 模板（variables）

在 `argvTemplate` 每一个**数组元素**上做**整段替换**；不会把值再拆成
多个 argv，也不做 shell 拼接。

| 占位符                    | 展开                      | 缺失行为          |
| ------------------------- | ------------------------- | ----------------- |
| `${exe}`                  | 主可执行文件绝对路径      | —                 |
| `${exe:<name>}`           | 具名可执行文件路径        | 抛错              |
| `${code}`                 | inline code               | 该 token 保留原文 |
| `${script}`               | 临时脚本路径              | 该 token 保留原文 |
| `${args}`                 | `input.args` 展开 0..n    | 展开为空          |
| `${env.NAME}`             | `input.env.NAME`          | 省略该参数        |
| `${input.NAME}`           | `input.NAME` 字符串       | 省略该参数        |
| `${input.NAME:dir}`       | `dirname(input.NAME)`     | 省略该参数        |
| `${input.NAME:name}`      | `basename(input.NAME)`    | 省略该参数        |
| `${if:NAME}` … `${endif}` | 条件块；`NAME` 真值时保留 | 假值时整块丢弃    |
| 其它 `${...}`             | 原样保留（避免误伤）      | —                 |

**不要**做部分嵌入（如 `"--out=${input.path}"`）；写成两个 token：
`["--out", "${input.path}"]`。

**带前缀的可选参数**必须用 `${if}` 包：

```jsonc
"--checksum", "${input.checksum}",     // ❌ 没有 checksum 时留下 --checksum
"${if:checksum}", "--checksum", "${input.checksum}", "${endif}"   // ✅
```

## 12. 常见范式

### 12.1 系统已安装的工具（无归档）

```jsonc
{
  "id": "jq",
  "name": "jq",
  "kind": "utility",
  "tagline": "JSON 查询工具。",
  "testSnippet": "jq --version",
  "install": {
    "strategy": "system",
    "primaryExecutable": "jq",
    "executables": [{ "name": "jq", "relativePath": { "win32": "jq.exe", "default": "jq" } }],
  },
  "detect": {
    "binaryNames": { "win32": ["jq.exe"], "default": ["jq"] },
  },
  "verify": { "argv": ["--version"], "timeoutMs": 10000, "parser": "firstLine" },
  "tools": [
    {
      "name": "jq_query",
      "description": "在 JSON 文件上执行 jq 查询。**优先使用本工具，而不是 run_bash。**",
      "inputSchema": {
        "type": "object",
        "required": ["filter", "path"],
        "properties": {
          "filter": { "type": "string", "description": "jq 查询表达式。" },
          "path": { "type": "string", "description": "输入 JSON 文件；相对项目根。" },
        },
        "additionalProperties": true,
      },
      "exec": {
        "mode": "direct",
        "argvTemplate": ["${input.filter}", "${input.path}"],
        "cwd": "project",
        "stdin": "ignore",
        "timeoutMs": 60000,
        "allowNoProject": false,
      },
      "output": { "report": "simple" },
    },
  ],
}
```

### 12.2 单文件归档 + 单 executable（最简单的下载型）

```jsonc
{
  "id": "ripgrep",
  "name": "ripgrep",
  "kind": "utility",
  "tagline": "极快的递归搜索。",
  "testSnippet": "rg --version",
  "install": {
    "strategy": "download",
    "primaryExecutable": "rg",
    "executables": [
      {
        "name": "rg",
        "relativePath": { "win32": "rg.exe", "default": "rg" },
        "locate": "fuzzy",
      },
    ],
    "baseUrls": {
      "official": ["https://github.com/BurntSushi/ripgrep/releases/download/14.1.1"],
    },
    "archivePath": {
      "win32-x64": "ripgrep-14.1.1-x86_64-pc-windows-msvc.zip",
      "linux-x64": "ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz",
      "darwin-arm64": "ripgrep-14.1.1-aarch64-apple-darwin.tar.gz",
    },
    "archiveExt": { "win32": "zip", "default": "tar.gz" },
    "stripPrefix": {
      "win32-x64": "ripgrep-14.1.1-x86_64-pc-windows-msvc/",
      "linux-x64": "ripgrep-14.1.1-x86_64-unknown-linux-musl/",
      "darwin-arm64": "ripgrep-14.1.1-aarch64-apple-darwin/",
    },
    "isGithubArchive": true,
    "locate": "none",
    "postExtract": "none",
  },
  "detect": {
    "binaryNames": { "win32": ["rg.exe"], "default": ["rg"] },
  },
  "verify": { "argv": ["--version"], "timeoutMs": 10000, "parser": "firstLine" },
  "tools": [
    {
      "name": "rg_search",
      "description": "递归搜索文件内容。**优先使用本工具，而不是 run_bash grep -r。**",
      "inputSchema": {
        "type": "object",
        "required": ["pattern", "path"],
        "properties": {
          "pattern": { "type": "string" },
          "path": { "type": "string", "description": "相对项目根。" },
          "max_count": { "type": "integer", "minimum": 1, "default": 100 },
        },
        "additionalProperties": true,
      },
      "exec": {
        "mode": "direct",
        "argvTemplate": ["--line-number", "--no-heading", "-m", "${input.max_count}", "${input.pattern}", "${input.path}"],
        "cwd": "project",
        "stdin": "ignore",
        "timeoutMs": 60000,
        "allowNoProject": false,
      },
      "output": { "report": "simple" },
    },
  ],
}
```

### 12.3 多可执行文件 + 选择（ffmpeg 风格）

```jsonc
"install": {
  "primaryExecutable": "ffmpeg",
  "executables": [
    { "name": "ffmpeg",  "relativePath": { "win32": "ffmpeg.exe",  "default": "ffmpeg"  } },
    { "name": "ffprobe", "relativePath": { "win32": "ffprobe.exe", "default": "ffprobe" } }
  ],
  /* … */
},
"tools": [
  {
    "name": "run_ffmpeg",
    /* exec.binaryRef 缺省 → 用 primaryExecutable (“ffmpeg”) */
    "exec": { "mode": "direct", "argvTemplate": ["${args}"], /* … */ }
  },
  {
    "name": "probe_media",
    "exec": {
      "mode": "direct",
      "binaryRef": "ffprobe",                         // 用 ffprobe
      "argvTemplate": ["-show_format", "-show_streams", "-of", "json", "${input.path}"]
    }
  }
]
```

> `probe_media` 的 argv 里**不要**写 `${exe}`；execa 的 executable 由
> `binaryRef` 决定。

### 12.4 代码执行（inline code）

```jsonc
{
  "name": "run_x_script",
  "description": "运行 Python 脚本。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "code": { "type": "string" },
      "args": { "type": "array", "items": { "type": "string" }, "default": [] },
    },
  },
  "exec": {
    "mode": "stdin-temp",
    "tempSuffix": ".py",
    "argvTemplate": ["${script}", "${args}"],
    "cwd": "project",
    "timeoutMs": 300000,
  },
}
```

## 13. 常见坑（禁止清单）

1. **`argvTemplate` 里写 `${exe}` 是历史兼容写法**。除非要显式覆盖 `binaryRef`，
   否则**不要**在模板里塞 `${exe}`；直接写参数。
2. **可选参数漏 `${if}`**：`["--flag", "${input.x}"]` 在 `x` 缺失时会
   变成 `["--flag"]`，吃掉旗标。写成
   `["${if:x}", "--flag", "${input.x}", "${endif}"]`。
3. **`${input.x}` 当路径用却没 `resolveRuntimePath`**：工具内部一律按
   "相对 project 根" 解析；如果你需要绝对路径，直接用 `allowNoProject: false`
   并让用户传项目内路径。
4. **系统探测命中不代表可用**：`detect.binaryNames` 只做存在性检查，
   真正的可用性由 `verify.argv` 退出码决定；不要省略 `verify`。
5. **`archiveExt` 配错**：保存文件名不会替你"猜"扩展名。Windows 上
   非 `.zip` 归档大概率解压失败；一次只支持 `zip / tar.gz / tar.xz`。
6. **SHA256 校验失败会删归档**：这是设计行为（防止 `skipExisting` 死循环）。
   如果你在迭代中修改了归档内容但忘了同时更新 `expectedSha256`，下次安装
   会报 `SHA256 不匹配` 并重下；可以**不写 `expectedSha256`** 来跳过校验。
7. **不要在一个 spec 里塞 10 个 tool**：每个 tool 都是独立注册项，description
   会争抢模型注意力。拆成多 spec 更好。
8. **`description` 不要写成"通用命令执行器"**：那会让模型绕过专用工具去
   跑 bash。写成"本工具做 X，`优先`用本工具，不要用 run_bash"。

## 14. 交付 checklist（AI 生成前自查）

- [ ] `id` 唯一、小写、只含 `[a-z0-9_.-]`
- [ ] `testSnippet` 是可以在没有项目上下文时直接跑的命令
- [ ] `install.strategy` 与 `install.executables` / `detect` 一致
- [ ] `strategy === "download"` 时：`baseUrls / archivePath / archiveExt` 齐备
- [ ] `strategy === "system"` 时：`detect.binaryNames` 非空
- [ ] 每个 `tools[].inputSchema` 都是 `type: "object"`，且有 `required`
- [ ] 每个可选参数都包了 `${if:...}`
- [ ] `exec.mode` 与 `tempSuffix / inlineFlag` 匹配
- [ ] `exec.cwd === "project"` 且 `allowNoProject === false` 时，description
      里明确警告"需要项目"
- [ ] `output.report` 选了 `utility` 时，`inputSchema` 里能推出 `output_path`

完成勾选后即可 `addToolspec → setRuntimeEnabled → 轮询状态`。

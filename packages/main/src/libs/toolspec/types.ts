// packages/main/src/libs/toolspec/types.ts
//
// Tool Spec 的唯一类型来源。
//
// 【设计边界】
//   - 本文件是**外部输入**的类型声明，所有字段都视为不可信数据；加载验证
//     由 loader.ts 负责；
//   - 不依赖 electron / fs / 具体引擎，纯类型；
//   - 本文件也导出 `LoadedToolSpec` 供 manager / API 层使用。
//
// 【与旧模型的关系】
//   - 旧的 `EngineRuntimeHandler` 由 spec 生成，不再是 class；
//   - 旧的 `catalog/*` 由 `tools: ToolSpecTool[]` 取代；
//   - 旧的 `engines/*.reg.ts` 常量被 programmatic spec 引用。

/** 工具分类（仅影响 UI 分组，不影响运行时行为）。 */
export type ToolSpecKind = "language" | "utility" | "sandbox";

/**
 * 安装策略。
 *
 * - `download`：从 URL 下载归档，解压到应用数据目录；
 * - `system`  ：不下载，只探测用户系统已安装的运行时。
 *
 * 旧版本有 `remote` 占位字段，本次不引入（无实际实现），避免误导。
 */
export type ToolSpecInstallStrategy = "download" | "system";

/**
 * 后处理钩子（解压后、验证前）。
 *
 * 未知 kind 会在加载时抛错 —— 不要静默回退。
 */
export type ToolSpecPostExtractKind =
    | "none"
    | "nodejs-symlink-repair"
    | "msys2-mirror"
    | "uv-python-install";

/** 解压后定位策略。 */
export type ToolSpecLocateMode = "none" | "fuzzy";

/** 版本探测输出解析策略。 */
export type ToolSpecVerifyParser =
    | "firstLine"
    | "firstLineStderr"
    | "stdout"
    | "stderr";

/** 执行模式。 */
export type ToolSpecExecMode =
    | "direct"       // argvTemplate 直接用（无 code/script 展开）
    | "inline-flag"  // `${code}` 展开；配合 inlineFlag
    | "stdin-temp";  // 写临时文件；`${script}` 展开

/** 报告策略。 */
export type ToolSpecReportMode = "default" | "utility" | "simple";

/** stdin 策略。 */
export type ToolSpecStdin = "ignore" | "inherit";

/** cwd 策略。 */
export type ToolSpecCwd = "project" | "process";

/**
 * 平台选择值。
 *
 * 主键：`<platform>-<arch>` / `<platform>` / `default`，优先级由
 * `pickPlatform()` 统一处理（toolspec/engine-factory.ts 导出）。
 */
export type PlatformMap<T> = { [key: string]: T };

/**
 * 单个可执行文件的声明。
 *
 * 【多 executable 的意义】
 *   1 个 spec 可能对应多个可执行文件（例如 ffmpeg 的 `ffmpeg` + `ffprobe`
 *   成对出现）。`executables` 是一等公民；`primaryExecutable` 是主入口
 *   （`verify` / 缺省 `${exe}` 引用 / 缺省 `detect` 都指向它）。
 *
 * 【命名约定】
 *   `name` 是**工具内部引用名**，`exec.argvTemplate` 里用 `${exe:<name>}`
 *   引用；`${exe}` 等价于 `${exe:<primaryExecutable>}`。
 */
export interface ToolSpecExecutable {
    /** 逻辑名（不可重复）。 */
    name: string;
    /** 相对运行时根的路径（PlatformMap）；`executableRelativePath` 曾被**废弃**。 */
    relativePath: PlatformMap<string>;
    /**
     * 归档内可能落到别的目录时的模糊定位策略。
     *
     * - `none`（默认）      ：按约定路径找；
     * - `fuzzy`             ：递归定位（限深 4 层）；
     * - 具体字符串（预留） ：留给未来实现。
     */
    locate?: ToolSpecLocateMode;
    /**
     * POSIX 上解压后的 chmod 模式；缺省时按 `postExtract` 的语义（zip 归档
     * 通常 0755；tar 保留原 mode）。
     *
     * 只在 linux / darwin 平台生效。
     */
    chmodMode?: number;
}

/** 安装配置。 */
export interface ToolSpecInstall {
    strategy: ToolSpecInstallStrategy;

    /** 主可执行文件名（引用 `executables[].name`）。 */
    primaryExecutable: string;

    /**
     * 全部可执行文件。
     *
     * 兼容性：旧 JSON 使用 `executableRelativePath`（无 `executables`），
     * loader 会**自动**合成 `executables = [{name: primaryExecutable,
     * relativePath: executableRelativePath, locate: install.locate}]`；
     * 新 JSON 应写 `executables`（是否同时给出 `executableRelativePath` 都
     * 会忽略后者）。
     */
    executables: ToolSpecExecutable[];

    /** 下载 base URL 列表；`china` 优先。 */
    baseUrls?: {
        official?: string[];
        china?: string[];
    };
    /** baseUrl 后面的路径（PlatformMap）。 */
    archivePath?: PlatformMap<string>;
    /** 归档扩展名；决定保存文件名与解压格式。 */
    archiveExt?: PlatformMap<"zip" | "tar.gz" | "tar.xz">;
    /** 归档 SHA256。 */
    expectedSha256?: PlatformMap<string>;
    /** 解压时剥离的前缀（PlatformMap）。 */
    stripPrefix?: PlatformMap<string | null>;
    /**
     * 是否为 GitHub Release 归档（中国区启用代理与浏览器 UA）。
     */
    isGithubArchive?: boolean;
    /**
     * 解压后模糊定位的**通用**开关。
     *
     * ⚠️ 与 `executables[].locate` 的区别：这里是**全局**兜底，落点是
     * "文件夹里找不到任一可执行文件时"；`executables[].locate` 是**单文件**
     * 级别。正常场景只需在 `executables[]` 里声明；此处保留给"整个归档
     * 都需要模糊处理"的场合（ffmpeg 的 npm 构建）。
     */
    locate?: ToolSpecLocateMode;
    /**
     * 是否允许 tar 归档中的符号链接（PlatformMap）。
     *
     * 上限：
     *   - `postExtract === "nodejs-symlink-repair"` 时强制 true（Unix）；
     *   - 其它场合默认 false（保持通用安全策略）。
     */
    allowSymlinks?: PlatformMap<boolean>;
    /** 解压后的后处理钩子。 */
    postExtract?: ToolSpecPostExtractKind;
    /** 钩子参数（可由具体钩子自行解释）。 */
    postExtractParams?: Record<string, unknown>;

    // ── 兼容字段（loader 会把它们翻译成 executables） ──
    /**
     * @deprecated 使用 `executables` 代替。若两个字段同时存在，此字段被忽略。
     */
    executableRelativePath?: PlatformMap<string>;
}

/** 系统探测配置。 */
export interface ToolSpecDetect {
    /** 按平台选择的可执行文件名列表；缺省时用 `primaryExecutable` 覆盖。 */
    binaryNames: PlatformMap<string[]>;
    /** 附加搜索目录；`~` 会展开为 home。 */
    extraDirs?: string[];
}

/** 版本验证配置。 */
export interface ToolSpecVerify {
    /** 主可执行文件的版本探测参数（如 `["--version"]`）。 */
    argv: string[];
    timeoutMs?: number;
    parser?: ToolSpecVerifyParser;
}

/** JSON Schema 子集（见 schema.ts）。 */
export type ToolSpecJsonSchema = Record<string, unknown>;

/** 执行配置。 */
export interface ToolSpecExec {
    /** 执行模式（决定 `${code}` / `${script}` 的展开方式）。 */
    mode: ToolSpecExecMode;

    /** inline-flag 模式下的 flag（如 `-e` / `-c`）；缺省不用 flag。 */
    inlineFlag?: string;

    /** stdin-temp 模式下的临时文件后缀（如 `.py` / `.js`）。 */
    tempSuffix?: string;

    /**
     * argv 模板。
     *
     * 支持的占位符：
     *   - `${exe}`                ── 主可执行文件
     *   - `${exe:<name>}`         ── 具名可执行文件
     *   - `${code}`               ── inline 代码
     *   - `${script}`             ── 临时脚本路径
     *   - `${args}`               ── `input.args` 数组（展开 0..n）
     *   - `${env.NAME}`           ── `input.env.NAME`（不存在则省略该参数）
     *   - `${input.NAME}`         ── `input.NAME` 的字符串表示（省略参数）
     *   - `${input.NAME:dir}`     ── `dirname(input.NAME)`
     *   - `${input.NAME:name}`    ── `basename(input.NAME)`
     *
     * 条件块：
     *   - `${if:NAME}` … `${endif}`：`NAME`（同 `${input}` 的语义）truthy
     *     时保留块内 token，否则丢弃整个块。
     */
    argvTemplate: string[];

    /** 执行时的 cwd。 */
    cwd?: ToolSpecCwd;

    /** 附加环境变量（工具级常量）。 */
    env?: Record<string, string>;

    /** stdin 策略（默认 ignore：避免交互命令挂起）。 */
    stdin?: ToolSpecStdin;

    /** 超时毫秒。 */
    timeoutMs?: number;

    /**
     * 无项目时是否允许执行。
     *
     * 语义：
     *   - `false`（默认）：无项目时**允许**执行 —— 适用于纯内联 / 探测命令
     *     （ffmpeg -version、bash -lc）。
     *   - `true`：无项目时**拒绝**执行 —— 适用于任何会写项目目录的操作
     *     （写临时脚本、建 venv、装依赖）。
     *
     * 早先的名字 `requiresProject` 语义相反，本次为新字段 `allowNoProject`
     * 以保持可读；旧字段仍兼容（`false` 等价 `allowNoProject: true`）。
     */
    allowNoProject?: boolean;

    /**
     * @deprecated 使用 `allowNoProject`。`false` 等价 `allowNoProject: true`。
     */
    requiresProject?: boolean;

    /**
     * 环境变量注入器：由 `engine-factory` / `tool-factory` 协同实现。
     *
     * `none`：不注入；
     * `uv`  ：注入 UV_* 三件套 + 中国区镜像；
     * `python`：同 `uv`（历史别名）。
     */
    envProvider?: "none" | "uv" | "python";
    /**
     * 本工具使用哪个可执行文件（引用 `install.executables[].name`）。
     *
     * 缺省时使用 `install.primaryExecutable`。
     *
     * 与 `${exe:<name>}` 的区别：
     *   - `binaryRef` 决定 **execa 的 executable**（argv[0]）；
     *   - `${exe}` / `${exe:<name>}` 只展开 argv 中的**参数**；
     *   - 通常两者一致 —— 因为同一 tool 只用一个 executable。
     *   - ffmpeg 场景：`probe_media` 的 `binaryRef = "ffprobe"`；argv 模板里
     *     **不写** `${exe}`（因为整个 argv 就是 ffprobe 的参数），
     *     `tool-factory` 会把 `binaryRef` 指定的路径作为 execa 的 executable。
     */
    binaryRef?: string;
}

/** 输出报告配置。 */
export interface ToolSpecOutput {
    report?: ToolSpecReportMode;
    /** 输出 shape（JSON Schema）；缺省时为宽松结构。 */
    shape?: ToolSpecJsonSchema;
}

/** 单个工具定义。 */
export interface ToolSpecTool {
    name: string;
    description: string;
    inputSchema: ToolSpecJsonSchema;
    exec: ToolSpecExec;
    output?: ToolSpecOutput;
}

/** 根规范。 */
export interface ToolSpec {
    /** 唯一 id。 */
    id: string;
    name: string;
    kind: ToolSpecKind;
    tagline: string;
    icon?: string;
    badge?: string;
    approximateDownloadMB?: number;
    /** 就绪后点击「测试一下」运行的代码片段。 */
    testSnippet: string;

    /** 安装配置。 */
    install: ToolSpecInstall;

    /** 系统探测配置（`strategy === "system"` 时必需）。 */
    detect?: ToolSpecDetect;

    /** 版本验证。 */
    verify: ToolSpecVerify;

    /** 暴露给 Agent 的工具列表。 */
    tools: ToolSpecTool[];
}

/** 加载后的 spec（带来源信息）。 */
export interface LoadedToolSpec {
    spec: ToolSpec;
    /**
     * 来源：
     *   - `builtin`     ：内建 JSON（`toolspec/builtin/*.json`）；
     *   - `programmatic`：代码预置（`toolspec/programmatic/*.ts`）；
     *   - `external`    ：用户新增（`<userData>/runtime/code/toolspecs/*.json`）。
     *
     * 优先级（低 → 高）：builtin < programmatic < external。
     */
    source: "builtin" | "programmatic" | "external";
    /** 外部文件路径（仅 external 有）。 */
    sourcePath?: string;
}
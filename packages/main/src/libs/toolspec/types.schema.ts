// packages/main/src/libs/toolspec/types.schema.ts
//
// Tool Spec 的 zod schema 与由 schema 推断出的 TypeScript 类型。
//
// 【设计边界】
//   - 对外仍以 types.ts 作为类型入口；types.ts 仅 re-export 本文件推断类型，
//     避免调用方迁移；
//   - 本文件不做 IO / electron 依赖，只做纯数据校验；
//   - 兼容旧字段 executableRelativePath：校验前会归一化为 executables[]。
//
// 【校验边界】
//   - 只校验“结构合法”，不校验网络可达性、归档 SHA、平台是否真有归档；
//     这些仍由 loader / manager 在安装阶段处理；
//   - 保留 unknown 字段（passthrough），避免未来字段被旧版本客户端丢弃。

import { z } from "zod";

export type PlatformMap<T> = Record<string, T>;

export const toolSpecKindSchema = z.enum([
    "language",
    "utility",
    "sandbox",
]);
export type ToolSpecKind = z.infer<typeof toolSpecKindSchema>;

export const toolSpecInstallStrategySchema = z.enum([
    "download",
    "system",
    "manual",
]);
export type ToolSpecInstallStrategy = z.infer<
    typeof toolSpecInstallStrategySchema
>;

export const toolSpecPostExtractKindSchema = z.enum([
    "none",
    "nodejs-symlink-repair",
    "msys2-mirror",
    "uv-python-install",
    "gimp-windows-installer",
]);
export type ToolSpecPostExtractKind = z.infer<
    typeof toolSpecPostExtractKindSchema
>;

export const toolSpecLocateModeSchema = z.enum(["none", "fuzzy"]);
export type ToolSpecLocateMode = z.infer<
    typeof toolSpecLocateModeSchema
>;

export const toolSpecVerifyParserSchema = z.enum([
    "firstLine",
    "firstLineStderr",
    "stdout",
    "stderr",
]);
export type ToolSpecVerifyParser = z.infer<
    typeof toolSpecVerifyParserSchema
>;

export const toolSpecExecModeSchema = z.enum([
    "direct",
    "inline-flag",
    "stdin-temp",
    "script-file",
]);
export type ToolSpecExecMode = z.infer<typeof toolSpecExecModeSchema>;

export const toolSpecReportModeSchema = z.enum([
    "default",
    "utility",
    "simple",
]);
export type ToolSpecReportMode = z.infer<
    typeof toolSpecReportModeSchema
>;

export const toolSpecStdinSchema = z.enum(["ignore", "inherit"]);
export type ToolSpecStdin = z.infer<typeof toolSpecStdinSchema>;

export const toolSpecCwdSchema = z.enum(["project", "process"]);
export type ToolSpecCwd = z.infer<typeof toolSpecCwdSchema>;

export const toolSpecJsonSchema = z.record(
    z.string(),
    z.unknown(),
);
export type ToolSpecJsonSchema = z.infer<typeof toolSpecJsonSchema>;

const platformMapSchema = <T extends z.ZodTypeAny>(value: T) =>
    z.record(z.string(), value);

export const toolSpecExecutableSchema = z
    .looseObject({
        name: z.string().min(1),
        relativePath: platformMapSchema(z.string().min(1)),
        locate: toolSpecLocateModeSchema.optional(),
        chmodMode: z.number().int().nonnegative().optional(),
    });
export type ToolSpecExecutable = z.infer<
    typeof toolSpecExecutableSchema
>;

/**
 * 兼容旧版 `executableRelativePath`。
 *
 * loader 仍支持“只写 executableRelativePath、不写 executables”的旧 JSON；
 * 这里在校验前做同样的归一化，避免新校验器把旧 spec 拒之门外。
 */
function normalizeLegacyExecutables(value: unknown): unknown {
    if (
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value)
    ) {
        return value;
    }

    const record = value as Record<string, unknown>;
    if (
        Array.isArray(record.executables) &&
        record.executables.length > 0
    ) {
        return value;
    }

    const primary = record.primaryExecutable;
    const legacy = record.executableRelativePath;
    if (typeof primary !== "string" || !primary.trim()) {
        return value;
    }
    if (
        legacy === null ||
        typeof legacy !== "object" ||
        Array.isArray(legacy)
    ) {
        return value;
    }

    return {
        ...record,
        executables: [
            {
                name: primary,
                relativePath: legacy,
                ...(record.locate !== undefined
                    ? { locate: record.locate }
                    : {}),
            },
        ],
    };
}

const toolSpecInstallObjectSchema = z
    .looseObject({
        strategy: toolSpecInstallStrategySchema,
        primaryExecutable: z.string().min(1),
        executables: z
            .array(toolSpecExecutableSchema)
            .min(1),

        baseUrls: z
            .looseObject({
                official: z.array(z.string()).optional(),
                china: z.array(z.string()).optional(),
            })
            .optional(),
        /**
         * 手动安装策略（strategy === "manual"）的浏览器下载页 URL。
         *
         * 官方 / 国内镜像按 `isChina` 选择；与 `baseUrls` 不同，这里是完整页面
         * URL，不会与 archivePath 拼接。
         */
        manualDownloadUrls: z
            .looseObject({
                official: z.array(z.string().min(1)).optional(),
                china: z.array(z.string().min(1)).optional(),
            })
            .optional(),
        archivePath: platformMapSchema(z.string()).optional(),
        archiveExt: platformMapSchema(
            z.enum(["zip", "tar.gz", "tar.xz"]),
        ).optional(),
        expectedSha256: platformMapSchema(z.string()).optional(),
        stripPrefix: platformMapSchema(z.string().nullable()).optional(),
        isGithubArchive: z.boolean().optional(),
        locate: toolSpecLocateModeSchema.optional(),
        allowSymlinks: platformMapSchema(z.boolean()).optional(),
        postExtract: toolSpecPostExtractKindSchema.optional(),
        postExtractParams: z
            .record(z.string(), z.unknown())
            .optional(),

        // 兼容字段。新 spec 使用 executables。
        executableRelativePath: platformMapSchema(
            z.string(),
        ).optional(),
    })
    .refine(
        (install) =>
            install.executables.some(
                (exe) => exe.name === install.primaryExecutable,
            ),
        {
            message:
                "install.primaryExecutable 必须是 install.executables[] 中的一项",
            path: ["primaryExecutable"],
        },
    )
    .refine(
        (install) =>
            new Set(install.executables.map((exe) => exe.name))
                .size === install.executables.length,
        {
            message: "install.executables[].name 不能重复",
            path: ["executables"],
        },
    )
    .refine(
        (install) =>
            install.strategy !== "manual" ||
            Boolean(
                install.manualDownloadUrls?.official?.length ||
                install.manualDownloadUrls?.china?.length,
            ),
        {
            message:
                'install.strategy 为 "manual" 时必须提供 install.manualDownloadUrls',
            path: ["manualDownloadUrls"],
        },
    );

export const toolSpecInstallSchema = z.preprocess(
    normalizeLegacyExecutables,
    toolSpecInstallObjectSchema,
);
export type ToolSpecInstall = z.infer<typeof toolSpecInstallSchema>;

export const toolSpecDetectSchema = z
    .looseObject({
        binaryNames: platformMapSchema(
            z.array(z.string().min(1)).min(1),
        ),
        extraDirs: z.array(z.string()).optional(),
    });
export type ToolSpecDetect = z.infer<typeof toolSpecDetectSchema>;

export const toolSpecVerifySchema = z
    .looseObject({
        argv: z.array(z.string()).min(1),
        timeoutMs: z.number().int().nonnegative().optional(),
        parser: toolSpecVerifyParserSchema.optional(),
    });
export type ToolSpecVerify = z.infer<typeof toolSpecVerifySchema>;

export const toolSpecExecSchema = z
    .looseObject({
        mode: toolSpecExecModeSchema,
        inlineFlag: z.string().min(1).optional(),
        tempSuffix: z.string().min(1).optional(),
        /**
         * 当前**没有项目**时，用命令行直接传入内联代码的 argv 模板。
         *
         * 仅用于 `stdin-temp` / `script-file` 等脚本模式：无项目时不会把
         * `code` 写到主进程 cwd 的 `.unigen/scripts/`，而是用本模板展开，
         * 通过 `${code}` 把代码作为 argv 直接交给运行时（例如
         * `node -e ...` / `uv run --no-project python -c ...`）。
         */
        noProjectArgvTemplate: z.array(z.string()).optional(),
        argvTemplate: z.array(z.string()),
        cwd: toolSpecCwdSchema.optional(),
        /**
         * 固定环境变量覆盖。值支持模板变量（见 tool-factory）：
         *   `${runtime.rootDir}` / `${runtime.exeDir}` / `${runtime.exe}`
         *   `${pathSep}` / `${osEnv:NAME}`
         */
        env: z.record(z.string(), z.string()).optional(),
        /**
         * 按平台覆盖 / 追加环境变量。
         *
         * key 为平台键（如 `linux` / `win32` / `darwin` / `win32-x64` /
         * `default`）；value 为 `{ ENV_NAME: template }`。
         *
         * 优先级：`env` < `envByPlatform` < `envPrependByPlatform` < `input.env`。
         */
        envByPlatform: platformMapSchema(
            z.record(z.string(), z.string()),
        ).optional(),
        /**
         * 按平台把目录列表 prepend 到列表型环境变量（如 `LD_LIBRARY_PATH`
         * / `DYLD_LIBRARY_PATH` / `PATH`）。
         *
         * 值示例：`{ linux: { LD_LIBRARY_PATH: ["${runtime.rootDir}/lib"] } }`
         * 每一项都会先做模板展开，空项丢弃；已有的 env 值会被保留、
         * 按平台分隔符拼接并去重（Windows 环境变量大小写不敏感）。
         */
        envPrependByPlatform: platformMapSchema(
            z.record(z.string(), z.array(z.string())),
        ).optional(),
        stdin: toolSpecStdinSchema.optional(),
        timeoutMs: z.number().int().nonnegative().optional(),
        allowNoProject: z.boolean().optional(),
        requiresProject: z.boolean().optional(),
        envProvider: z.enum(["none", "uv", "python"]).optional(),
        binaryRef: z.string().min(1).optional(),
    });
export type ToolSpecExec = z.infer<typeof toolSpecExecSchema>;

export const toolSpecOutputSchema = z
    .looseObject({
        report: toolSpecReportModeSchema.optional(),
        shape: toolSpecJsonSchema.optional(),
    });
export type ToolSpecOutput = z.infer<typeof toolSpecOutputSchema>;

export const toolSpecToolSchema = z
    .looseObject({
        name: z.string().min(1),
        description: z.string().min(1),
        inputSchema: toolSpecJsonSchema,
        exec: toolSpecExecSchema,
        output: toolSpecOutputSchema.optional(),
    });
export type ToolSpecTool = z.infer<typeof toolSpecToolSchema>;

export const toolSpecSchema = z
    .looseObject({
        id: z.string().min(1),
        name: z.string().min(1),
        kind: toolSpecKindSchema,
        tagline: z.string(),
        icon: z.string().optional(),
        badge: z.string().optional(),
        approximateDownloadMB: z
            .number()
            .nonnegative()
            .optional(),
        testSnippet: z.string(),
        install: toolSpecInstallSchema,
        detect: toolSpecDetectSchema.optional(),
        verify: toolSpecVerifySchema,
        tools: z.array(toolSpecToolSchema).min(1),
    })
    .refine(
        (spec) =>
            spec.install.strategy !== "system" ||
            spec.detect !== undefined,
        {
            message: 'install.strategy 为 "system" 时必须提供 detect',
            path: ["detect"],
        },
    );
export type ToolSpec = z.infer<typeof toolSpecSchema>;
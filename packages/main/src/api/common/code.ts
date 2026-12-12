// packages/main/src/api/common/code.ts
//
// 代码运行时 / 本机工具对 renderer 暴露的 oRPC 接口。
//
// 本次改动只有一处：`listPackages` 的 input schema 增加 `force` 字段，与
// `PackageManager.listStatus({ force })` 对齐。语义：
//   - 未传 / false：用 manager 的 `#statusCache`（无 probe IO）；
//   - true：跳过缓存，全量 probe（前端「刷新」按钮用）。

import { codeRuntimeManager } from "$libs/coderuntime/index.js";
import {
    getPackageManager,
    installPackageFromJson as installPackageSpecFromJson,
    packagesUninstall,
} from "$libs/packages/index.js";
import { stableConfig } from "$libs/store/stable.js";
import { createEngineFromSpec } from "$libs/toolspec/engine-factory.js";
import type { LoadedToolSpec } from "$libs/toolspec/types.js";
import { toolSpecSchema } from "$libs/toolspec/types.schema.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { WindowService } from "$libs/utils/window.js";
import type {
    CodeRuntimeConfig,
    CodeRuntimeEngineConfig,
    CodeRuntimeEngineStatus
} from "$types/appconfig.js";
import { os } from "@orpc/server";
import { dialog } from "electron";
import Logger from "electron-log/main.js";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { RpcContext } from "../type.js";
import {
    runtimeIdSchema,
    runtimeInfoFromSpec,
    type RuntimeInfo,
} from "./code.cfg.js";
import { formatToolspecError } from "./code.toolspec.js";

// ── 配置归一化 ──────────────────────────────────────────────────

function pickEngineConfig(raw: unknown): CodeRuntimeEngineConfig {
    const source = (
        raw !== null && typeof raw === "object" ? raw : {}
    ) as Record<string, unknown>;

    const out: CodeRuntimeEngineConfig = {
        enabled: source.enabled === true,
    };
    const put = (
        key:
            | "version"
            | "archiveUrl"
            | "archiveSha256"
            | "extractStripPrefix"
            | "executableRelativePath"
            | "registry",
    ): void => {
        const value = source[key];
        if (typeof value !== "string") return;
        const trimmed = value.trim();
        if (!trimmed) return;
        out[key] = trimmed;
    };
    put("version");
    put("archiveUrl");
    put("archiveSha256");
    put("extractStripPrefix");
    put("executableRelativePath");
    put("registry");
    return out;
}

/**
 * 按配置里的实际键重建 engines 配置（保留未知键，避免误删用户数据）。
 */
function buildEngineConfigs(source: unknown): CodeRuntimeConfig["engines"] {
    const raw = (
        source !== null && typeof source === "object" ? source : {}
    ) as Record<string, unknown>;
    const out: Record<string, CodeRuntimeEngineConfig> = {};
    for (const [id, cfg] of Object.entries(raw)) {
        out[id] = pickEngineConfig(cfg);
    }
    return out;
}

function readCodeRuntimeConfig(): CodeRuntimeConfig {
    const current = stableConfig().get("codeRuntime") as
        | CodeRuntimeConfig
        | undefined;
    return {
        engines: buildEngineConfigs(current?.engines),
    };
}

// ── runtime 状态 schema ────────────────────────────────────────

const runtimeStateSchema = z.object({
    id: runtimeIdSchema,
    status: z.enum(["disabled", "preparing", "ready", "failed"]),
    version: z.string().optional(),
    progress: z.number().optional(),
    message: z.string().optional(),
    error: z.string().optional(),
});

const runtimeInfoSchema = z.object({
    id: runtimeIdSchema,
    name: z.string(),
    kind: z.enum(["language", "sandbox", "utility"]),
    tagline: z.string(),
    icon: z.string().optional(),
    badge: z.string().optional(),
    approximateDownloadMB: z.number().optional(),
    testSnippet: z.string(),
    available: z.boolean().optional(),
});

const runtimeEntrySchema = z.object({
    info: runtimeInfoSchema,
    state: runtimeStateSchema,
    /**
     * 是否允许删除“工具规范 / 来源”。
     *
     * 仅 external spec 为 true；builtin / programmatic 不可被 removeToolspec
     * 删除。客户端可用它控制“删除工具规范”按钮。
     */
    removable: z.boolean(),
});

const runtimeTestResultSchema = z.object({
    ok: z.boolean(),
    output: z.string(),
    elapsedMs: z.number().nonnegative(),
    error: z.string().optional(),
    specSource: z.enum(["builtin", "programmatic", "external"]).optional(),
});

const toolspecRowSchema = z.object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(["language", "sandbox", "utility"]),
    tagline: z.string(),
    badge: z.string().optional(),
    icon: z.string().optional(),
    approximateDownloadMB: z.number().optional(),
    testSnippet: z.string(),
    specSource: z.enum(["builtin", "programmatic", "external"]),
    removable: z.boolean(),
    enabled: z.boolean(),
    state: runtimeStateSchema,
});

const packageSpecSchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    manager: z.enum(["uv", "npm"]),
    package: z.string().min(1),
    executable: z.string().min(1),
    argvTemplate: z.array(z.string()).optional(),
    timeoutMs: z.number().nonnegative().optional(),
    description: z.string().optional(),
    managerPath: z.string().optional(),
});

const packageStateSchema = z.object({
    manager: z.enum(["uv", "npm"]),
    package: z.string(),
    lastEnsuredAt: z.number(),
    version: z.string().optional(),
    lastError: z.string().optional(),
});

const packageStatusSchema = z.discriminatedUnion("status", [
    z.object({
        status: z.literal("ready"),
        executablePath: z.string(),
        version: z.string().optional(),
    }),
    z.object({
        status: z.literal("installing"),
    }),
    z.object({
        status: z.literal("failed"),
        error: z.string(),
    }),
]);

const packageRowSchema = z.object({
    spec: packageSpecSchema,
    state: packageStateSchema.optional(),
    status: packageStatusSchema,
});

const installFromFileResultSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("toolspec"),
        value: runtimeEntrySchema,
    }),
    z.object({
        type: z.literal("package"),
        value: packageRowSchema,
    }),
]);

type RuntimeState = z.infer<typeof runtimeStateSchema>;
type RuntimeEntry = z.infer<typeof runtimeEntrySchema>;
type RuntimeTestResult = z.infer<typeof runtimeTestResultSchema>;
type ToolspecRow = z.infer<typeof toolspecRowSchema>;
type PackageRow = z.infer<typeof packageRowSchema>;
type InstallFromFileResult = z.infer<typeof installFromFileResultSchema>;

// ── 状态合成 ────────────────────────────────────────────────────

function toRuntimeState(
    id: string,
    engineCfg: CodeRuntimeEngineConfig | undefined,
    enabled: boolean,
): RuntimeState {
    if (!enabled) return { id, status: "disabled" };

    const raw = codeRuntimeManager.getState(id);
    const status: CodeRuntimeEngineStatus = raw ?? { state: "not_ready" };

    switch (status.state) {
        case "ready":
            return {
                id,
                status: "ready",
                version: status.verifiedVersion ?? engineCfg?.version,
            };
        case "installing":
            return {
                id,
                status: "preparing",
                progress: status.progress ?? 0,
                message: status.message ?? "正在准备…",
            };
        case "failed":
        case "interrupted":
            return {
                id,
                status: "failed",
                error:
                    status.lastError ??
                    status.message ??
                    "启动失败，请查看日志或重试。",
                progress: status.progress,
                message: status.message,
            };
        case "not_ready":
        default:
            return {
                id,
                status: "preparing",
                progress: status.progress ?? 0,
                message: status.message ?? "尚未安装，正在准备…",
            };
    }
}

function specToRuntimeInfo(spec: LoadedToolSpec): RuntimeInfo {
    return runtimeInfoFromSpec({
        id: spec.spec.id,
        name: spec.spec.name,
        kind: spec.spec.kind,
        tagline: spec.spec.tagline,
        icon: spec.spec.icon,
        badge: spec.spec.badge,
        approximateDownloadMB: spec.spec.approximateDownloadMB,
        testSnippet: spec.spec.testSnippet,
    });
}

function specToEntry(
    spec: LoadedToolSpec,
    cfg: CodeRuntimeConfig,
): RuntimeEntry {
    const id = spec.spec.id;
    const engineCfg: CodeRuntimeEngineConfig | undefined = cfg.engines[id];
    const enabled = engineCfg?.enabled === true;
    return {
        info: specToRuntimeInfo(spec),
        state: toRuntimeState(id, engineCfg, enabled),
        removable: spec.source === "external",
    };
}

// ── 统一 JSON 导入辅助 ──────────────────────────────────────────

interface PickedJsonFile {
    filePath: string;
    raw: string;
    json: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
    );
}

/**
 * 仅做“像不像 package spec”的轻量判断，真正的 package 校验交给
 * `installPackageSpecFromJson`。
 */
function looksLikePackageSpec(value: unknown): boolean {
    if (!isRecord(value)) return false;
    if (typeof value.manager === "string") return true;
    return (
        typeof value.package === "string" &&
        typeof value.executable === "string"
    );
}

async function pickJsonFile(
    context: RpcContext,
): Promise<PickedJsonFile | null> {
    const result = await WindowService.instance.withModalWindow(
        context,
        (parent) =>
            dialog.showOpenDialog(parent, {
                title: "导入软件或包规范（JSON）",
                buttonLabel: "导入",
                properties: ["openFile", "dontAddToRecent"],
                filters: [
                    {
                        name: "JSON 文件",
                        extensions: ["json"],
                    },
                ],
            }),
    );

    if (result.canceled || result.filePaths.length === 0) {
        return null;
    }

    const filePath = result.filePaths[0];
    if (!filePath) return null;

    let raw: string;
    try {
        raw = await readFile(filePath, "utf8");
    } catch (error) {
        throw new Error(
            `读取 JSON 文件失败：${formatToolspecError(error)}`,
            { cause: error },
        );
    }

    const normalized = raw.replace(/^\uFEFF/u, "");
    let json: unknown;
    try {
        json = JSON.parse(normalized);
    } catch (error) {
        throw new Error(
            `JSON 文件不是合法 JSON：${formatToolspecError(error)}`,
            { cause: error },
        );
    }

    return { filePath, raw: normalized, json };
}

async function findToolspec(id: string): Promise<LoadedToolSpec> {
    const specs = await codeRuntimeManager.listToolspecs();
    const loaded = specs.find((item) => item.spec.id === id);
    if (!loaded) {
        throw new Error(`工具规范 "${id}" 导入后未出现在列表中。`);
    }
    return loaded;
}

async function findPackageRow(id: string): Promise<PackageRow> {
    const manager = await getPackageManager();
    // 导入后立即查询：带 force 保证反映"刚刚装好"的状态。
    const rows = await manager.listStatus({
        installedOnly: false,
        force: true,
    });
    const row = rows.find((item) => item.spec.id === id);
    if (!row) {
        throw new Error(`软件包 "${id}" 安装后未出现在列表中。`);
    }
    return row;
}

async function installPackageFromPickedJson(
    picked: PickedJsonFile,
): Promise<InstallFromFileResult> {
    const result = await installPackageSpecFromJson(picked.raw);
    if (result.status.status !== "ready") {
        const reason =
            result.status.status === "failed"
                ? result.status.error
                : "安装未完成";
        throw new Error(
            `软件包 "${result.id ?? "未知"}" 安装失败：${reason}`,
        );
    }

    const fallbackId =
        isRecord(picked.json) && typeof picked.json.id === "string"
            ? picked.json.id
            : undefined;
    const packageId = result.id ?? fallbackId;
    if (!packageId) {
        throw new Error("软件包安装完成，但无法确定其 id。");
    }

    return {
        type: "package",
        value: await findPackageRow(packageId),
    };
}

async function installToolspecFromPickedJson(
    picked: PickedJsonFile,
): Promise<InstallFromFileResult> {
    const spec = toolSpecSchema.parse(picked.json);
    await codeRuntimeManager.addToolspec(spec);

    const loaded = await findToolspec(spec.id);
    return {
        type: "toolspec",
        value: specToEntry(loaded, readCodeRuntimeConfig()),
    };
}

async function installPickedJson(
    picked: PickedJsonFile,
): Promise<InstallFromFileResult> {
    if (looksLikePackageSpec(picked.json)) {
        return installPackageFromPickedJson(picked);
    }
    return installToolspecFromPickedJson(picked);
}

// ── Procedures ──────────────────────────────────────────────────

const listRuntimes = os
    .input(z.void())
    .output(z.array(runtimeEntrySchema))
    .handler(async () => {
        const cfg = readCodeRuntimeConfig();
        const specs = await codeRuntimeManager.listToolspecs();
        return specs.map((spec) => specToEntry(spec, cfg));
    });

const setRuntimeEnabled = os
    .input(
        z.object({
            id: runtimeIdSchema,
            enabled: z.boolean(),
        }),
    )
    .output(runtimeEntrySchema)
    .handler(async ({ input }) => {
        const specs = await codeRuntimeManager.listToolspecs();
        const spec = specs.find((item) => item.spec.id === input.id);
        if (!spec) {
            throw new Error(`未知的工具：${input.id}`);
        }

        if (input.enabled) {
            await codeRuntimeManager.assertInstallable(input.id);
        }

        const current = readCodeRuntimeConfig();
        const engines: CodeRuntimeConfig["engines"] = {
            ...current.engines,
        };
        engines[input.id] = {
            ...(engines[input.id] ?? { enabled: false }),
            enabled: input.enabled,
        };
        const next: CodeRuntimeConfig = { engines };
        stableConfig().set("codeRuntime", next);

        if (input.enabled) {
            void codeRuntimeManager
                .ensureEngine(input.id)
                .catch((error: unknown) => {
                    Logger.error(
                        `[CodeRuntime] 启用 ${input.id} 失败：${error instanceof Error
                            ? error.message
                            : String(error)
                        }`,
                    );
                });
        } else {
            void codeRuntimeManager
                .disableEngine(input.id)
                .catch((error: unknown) => {
                    Logger.warn(
                        `[CodeRuntime] 停用 ${input.id} 失败：${error instanceof Error
                            ? error.message
                            : String(error)
                        }`,
                    );
                });
        }

        return specToEntry(spec, next);
    });

const testRuntime = os
    .input(
        z.object({
            id: runtimeIdSchema,
            code: z.string().min(1),
        }),
    )
    .output(runtimeTestResultSchema)
    .handler(async ({ input }): Promise<RuntimeTestResult> => {
        const specs = await codeRuntimeManager.listToolspecs();
        const loaded = specs.find((item) => item.spec.id === input.id);
        if (!loaded) {
            return {
                ok: false,
                output: "",
                elapsedMs: 0,
                error: `未知的工具：${input.id}`,
                specSource: undefined,
            };
        }

        const cfg = readCodeRuntimeConfig();
        if (!cfg.engines[input.id]?.enabled) {
            return {
                ok: false,
                output: "",
                elapsedMs: 0,
                error: "工具尚未启用，请先开启。",
                specSource: loaded.source,
            };
        }

        try {
            await codeRuntimeManager.assertReady(input.id);
        } catch (err) {
            return {
                ok: false,
                output: "",
                elapsedMs: 0,
                error: `环境尚未就绪：${err instanceof Error ? err.message : String(err)
                    }`,
                specSource: loaded.source,
            };
        }

        const start = Date.now();
        try {
            const result = await executeTestBySpec(loaded, input.code);
            return {
                ok: result.exit_code === 0,
                output:
                    (result.stdout || result.stderr).trim() || "（无输出）",
                elapsedMs: Date.now() - start,
                error:
                    result.exit_code === 0
                        ? undefined
                        : result.stderr?.trim() || "执行失败",
                specSource: loaded.source,
            };
        } catch (err) {
            return {
                ok: false,
                output: "",
                elapsedMs: Date.now() - start,
                error: err instanceof Error ? err.message : String(err),
                specSource: loaded.source,
            };
        }
    });

interface ExecutedOutput {
    exit_code: number;
    stdout: string;
    stderr: string;
}

async function executeTestBySpec(
    loaded: LoadedToolSpec,
    code: string,
): Promise<ExecutedOutput> {
    const spec = loaded.spec;
    const primaryTool = spec.tools[0]!;
    const mode = primaryTool.exec.mode;

    if (mode === "inline-flag" || mode === "stdin-temp") {
        const { createToolsFromSpec } = await import(
            "$libs/toolspec/tool-factory.js"
        );
        const { assembleBuiltinHooks } = await import(
            "$libs/toolspec/builtin-hooks.js"
        );
        const { codeRuntimeManager: mgr } = await import(
            "$libs/coderuntime/index.js"
        );
        const { buildUvEnv: uvEnv } = await import(
            "$libs/toolspec/programmatic/python.runtime.js"
        );

        const tools = createToolsFromSpec({
            spec,
            resolveRuntime: () => mgr.assertReady(spec.id),
            buildEnv: (provider) =>
                provider === "uv" || provider === "python" ? uvEnv() : {},
            hooks: assembleBuiltinHooks(),
        });
        const def = tools.find((t) => t.name === primaryTool.name);
        if (!def) {
            throw new Error(
                `[${spec.id}] 无法为工具 "${primaryTool.name}" 构造执行器。`,
            );
        }
        const parsed = def.inputSchema.parse({ code });
        const out = (await def.execute(parsed)) as {
            exit_code: number;
            stdout: string;
            stderr: string;
        };
        return {
            exit_code: out.exit_code,
            stdout: out.stdout,
            stderr: out.stderr,
        };
    }

    const { spec: loadedSpec } = loaded;
    const handler = createEngineFromSpec(loadedSpec);
    const runtime = await codeRuntimeManager.assertReady(spec.id);

    const timeoutMs = loadedSpec.verify.timeoutMs ?? 15_000;
    const { executable, argv } = handler.buildVerifyCommand
        ? await handler.buildVerifyCommand(runtime.executablePath)
        : {
            executable: runtime.executablePath,
            argv: [...loadedSpec.verify.argv],
        };

    const { execa } = await import("execa");
    const result = await execa(executable, argv, {
        reject: false,
        windowsHide: true,
        timeout: timeoutMs,
    });
    return {
        exit_code: typeof result.exitCode === "number" ? result.exitCode : -1,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
    };
}

// ── 工具规范管理 API ────────────────────────────────────────────

const listToolspecs = os
    .input(z.void())
    .output(z.array(toolspecRowSchema))
    .handler(async (): Promise<ToolspecRow[]> => {
        const cfg = readCodeRuntimeConfig();
        const specs = await codeRuntimeManager.listToolspecs();
        return specs.map((loaded) => {
            const id = loaded.spec.id;
            const engineCfg: CodeRuntimeEngineConfig | undefined =
                cfg.engines[id];
            const enabled = engineCfg?.enabled === true;
            return {
                id,
                name: loaded.spec.name,
                kind: loaded.spec.kind,
                tagline: loaded.spec.tagline,
                badge: loaded.spec.badge,
                icon: loaded.spec.icon,
                approximateDownloadMB:
                    loaded.spec.approximateDownloadMB,
                testSnippet: loaded.spec.testSnippet,
                specSource: loaded.source,
                removable: loaded.source === "external",
                enabled,
                state: toRuntimeState(id, engineCfg, enabled),
            };
        });
    });

// 统一导入入口：选择一个 JSON 文件后，根据内容分派到 toolspec / package。
// 为兼容现有 renderer 调用，导出名仍保留 addToolspecFromFile；
// 建议后续把对外的 procedure 名改为 installFromFile。
const installFromFile = os
    .input(z.void())
    .output(installFromFileResultSchema.nullable())
    .handler(async ({ context }): Promise<InstallFromFileResult | null> => {
        const ctx = context as RpcContext;
        try {
            const picked = await pickJsonFile(ctx);
            if (!picked) return null;
            return await installPickedJson(picked);
        } catch (error) {
            throwUnprocessable(formatToolspecError(error));
        }
    });

const removeToolspec = os
    .input(z.object({ id: z.string().min(1) }))
    .output(
        z.object({
            ok: z.boolean(),
            deleted: z.boolean(),
            reason: z.string().optional(),
        }),
    )
    .handler(async ({ input }) => {
        try {
            const specs = await codeRuntimeManager.listToolspecs();
            const spec = specs.find(
                (item) => item.spec.id === input.id,
            );
            if (!spec) {
                return {
                    ok: false,
                    deleted: false,
                    reason: `未知的工具：${input.id}`,
                };
            }
            if (spec.source !== "external") {
                return {
                    ok: false,
                    deleted: false,
                    reason: `内置工具 "${input.id}" 不可删除。`,
                };
            }

            const cfg = readCodeRuntimeConfig();
            const engineConfig = cfg.engines[input.id];
            const engines: CodeRuntimeConfig["engines"] = {
                ...cfg.engines,
            };
            let configChanged = false;

            if (engineConfig?.enabled) {
                try {
                    await codeRuntimeManager.disableEngine(input.id);
                } catch (error) {
                    Logger.warn(
                        `[CodeRuntime] 删除前停用 ${input.id} 失败：${error instanceof Error
                            ? error.message
                            : String(error)
                        }`,
                    );
                }
                engines[input.id] = {
                    ...engineConfig,
                    enabled: false,
                };
                configChanged = true;
            }

            if (configChanged) {
                stableConfig().set("codeRuntime", { engines });
            }

            const result = await codeRuntimeManager.removeToolspec(
                input.id,
            );

            // 只有 spec 文件确实删除成功后才清理 engine 配置；
            // 若删除失败，至少保留“已停用”的配置，避免状态与磁盘不一致。
            if (
                result.deleted &&
                Object.prototype.hasOwnProperty.call(engines, input.id)
            ) {
                delete engines[input.id];
                stableConfig().set("codeRuntime", { engines });
            }

            return {
                ok: result.deleted,
                deleted: result.deleted,
                reason: result.reason,
            };
        } catch (error) {
            return {
                ok: false,
                deleted: false,
                reason:
                    error instanceof Error ? error.message : String(error),
            };
        }
    });

// ── 二级软件包管理 API ──────────────────────────────────────────

/**
 * 列出已安装的软件包。
 *
 * **force 语义**：
 *   - 未传 / false → 使用 `PackageManager.#statusCache`（0 次 probe）；
 *   - true → 跳过缓存，全量 probe（前端「刷新」按钮用）。
 *
 * 只读操作，**不触发授权**：
 *   - runtime 未启用 / 未就绪 → 该包返回 `failed`（"尚未安装"），不弹窗；
 *   - 授权只在 `packagesEnsure` / `packagesExec` 内部触发（用户明确意图）。
 */
const listPackages = os
    .input(
        z
            .object({
                installedOnly: z.boolean().optional(),
                force: z.boolean().optional(),
            })
            .optional(),
    )
    .output(z.array(packageRowSchema))
    .handler(async ({ input }) => {
        const manager = await getPackageManager();
        const rows = await manager.listStatus({
            installedOnly: input?.installedOnly ?? true,
            force: input?.force ?? false,
        });
        return rows.map((row) => ({
            spec: row.spec,
            state: row.state,
            status: row.status,
        }));
    });

const uninstallPackage = os
    .input(z.object({ id: z.string().min(1) }))
    .output(
        z.object({
            ok: z.boolean(),
            removed: z.boolean(),
            error: z.string().optional(),
        }),
    )
    .handler(async ({ input }) => {
        try {
            const { removed } = await packagesUninstall(input.id);
            return { ok: removed, removed };
        } catch (error) {
            return {
                ok: false,
                removed: false,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    });

export default {
    listRuntimes,
    setRuntimeEnabled,
    testRuntime,
    listToolspecs,
    removeToolspec,
    installFromFile,
    listPackages,
    uninstallPackage,
};
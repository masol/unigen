// packages/main/src/api/common/code.ts
//
// 代码运行时 / 本机工具对 renderer 暴露的 oRPC 接口。

import { codeRuntimeManager } from "$libs/coderuntime/index.js";
import { stableConfig } from "$libs/store/stable.js";
import { createEngineFromSpec } from "$libs/toolspec/engine-factory.js";
import type { LoadedToolSpec } from "$libs/toolspec/types.js";
import type {
    CodeRuntimeConfig,
    CodeRuntimeEngineConfig,
    CodeRuntimeEngineStatus
} from "$types/appconfig.js";
import { os } from "@orpc/server";
import Logger from "electron-log/main.js";
import { z } from "zod";
import {
    runtimeIdSchema,
    runtimeInfoFromSpec,
    type RuntimeInfo,
} from "./code.cfg.js";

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

type RuntimeState = z.infer<typeof runtimeStateSchema>;
type RuntimeEntry = z.infer<typeof runtimeEntrySchema>;
type RuntimeTestResult = z.infer<typeof runtimeTestResultSchema>;
type ToolspecRow = z.infer<typeof toolspecRowSchema>;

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
    };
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

const addToolspec = os
    .input(
        z.object({
            spec: z.record(z.string(), z.unknown()),
        }),
    )
    .output(
        z.object({
            ok: z.boolean(),
            id: z.string().optional(),
            error: z.string().optional(),
        }),
    )
    .handler(async ({ input }) => {
        try {
            const rawId = (input.spec as { id?: unknown }).id;
            if (typeof rawId !== "string" || !rawId.trim()) {
                return {
                    ok: false,
                    error: '工具规范缺少有效 "id" 字段',
                };
            }
            await codeRuntimeManager.addToolspec(
                input.spec as unknown as Parameters<
                    typeof codeRuntimeManager.addToolspec
                >[0],
            );
            return { ok: true, id: rawId };
        } catch (error) {
            return {
                ok: false,
                error:
                    error instanceof Error ? error.message : String(error),
            };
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
            const cfg = readCodeRuntimeConfig();
            if (cfg.engines[input.id]?.enabled) {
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
                const engines = { ...cfg.engines };
                delete engines[input.id];
                stableConfig().set("codeRuntime", { engines });
            }

            const result = await codeRuntimeManager.removeToolspec(
                input.id,
            );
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

export default {
    listRuntimes,
    setRuntimeEnabled,
    testRuntime,
    listToolspecs,
    addToolspec,
    removeToolspec,
};
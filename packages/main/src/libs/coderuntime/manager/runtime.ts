// packages/main/src/libs/coderuntime/manager/runtime.ts
//
// 运行时解析：
//   - 从状态 + 磁盘自愈出「已就绪」的 `ReadyRuntime`；
//   - 已就绪但没有可执行文件时，回退到系统已安装版本；
//   - 多 executable 场景的路径回填。
//
// 数据来源优先级（与原实现一致）：
//   1. `status.executablePath`（权威）；
//   2. `status.installedRoot + primaryRel`（兼容旧状态）；
//   3. `rootDir + primaryRel`（磁盘自愈）；
//   4. 系统探测；
//   5. 收敛为 `not_ready` 并抛错。

import { stableConfig } from "$libs/store/stable.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { codeRuntimeDir } from "$libs/utils/sys/dir.js";
import type {
    CodeRuntimeEngineId,
    CodeRuntimeEngineStatus,
} from "$types/appconfig.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import type {
    EngineRuntimeHandler,
    ReadyRuntime,
    ReadyRuntimeExecutables,
} from "../types.js";
import type { SpecCache } from "./spec.js";
import type { StatusManager } from "./status.js";

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function pathExists(target: string): Promise<boolean> {
    try {
        await fs.access(target);
        return true;
    } catch {
        return false;
    }
}

function buildExecutablesMap(
    named: Record<string, string> | undefined,
    primaryPath: string,
    primaryName: string,
): ReadyRuntimeExecutables {
    const src = named ?? {};
    const out: Record<string, string> = { ...src };
    if (!out[primaryName]) out[primaryName] = primaryPath;
    return out;
}

export class RuntimeResolver {
    constructor(
        private readonly status: StatusManager,
        private readonly specs: SpecCache,
    ) { }

    async detectSystemExecutable(
        engineId: string,
        handler: EngineRuntimeHandler,
    ): Promise<string | null> {
        if (!handler.detectSystemExecutable) return null;
        try {
            const path = await handler.detectSystemExecutable();
            return typeof path === "string" && path.trim() ? path : null;
        } catch (error) {
            Logger.warn(
                `[CodeRuntime] 探测系统 ${engineId} 失败：${errorMessage(error)}`,
            );
            return null;
        }
    }

    /**
     * 探测 + 验证系统运行时，成功后写 ready 状态，返回 `ReadyRuntime`。
     * 验证失败抛不可处理异常（用户需要修复或重装）。
     */
    async resolveSystem(
        engineId: string,
        handler: EngineRuntimeHandler,
        signal?: AbortSignal,
    ): Promise<ReadyRuntime | null> {
        const systemExe = await this.detectSystemExecutable(engineId, handler);
        if (!systemExe) return null;

        const systemRoot = dirname(systemExe);
        let version: string;
        try {
            version = await handler.verifyExecutable(systemExe, { signal });
        } catch (error) {
            throwUnprocessable(
                `检测到系统安装的 ${engineId}（${systemExe}），但验证失败：` +
                `${errorMessage(error)}。请修复或重新安装后重试。`,
            );
        }
        Logger.log(
            `[CodeRuntime] ${engineId} 使用系统已安装的运行时：${systemExe}（${version}）`,
        );

        // 多 executable 场景：按 systemPath 让引擎定位同目录其它 executable，
        // 并以 primaryExecutable 作为主入口的 key（与 ReadyRuntime 语义一致）。
        const primaryName = await this.primaryExecutableName(engineId);
        let executables: ReadyRuntimeExecutables = { [primaryName]: systemExe };
        if (handler.locateExecutables) {
            try {
                const named = await handler.locateExecutables({
                    systemPath: systemExe,
                    signal,
                });
                executables = buildExecutablesMap(
                    named,
                    systemExe,
                    primaryName,
                );
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] ${engineId} 系统运行时多 executable 定位失败：${errorMessage(error)}`,
                );
            }
        }

        this.status.write(engineId, {
            state: "ready",
            installedRoot: systemRoot,
            executablePath: systemExe,
            verifiedVersion: version,
            lastError: null,
            phase: null,
            message: null,
            progress: 100,
        });
        return {
            engine: engineId,
            executablePath: systemExe,
            executables,
            rootDir: systemRoot,
        };
    }

    async primaryExecutableName(engineId: string): Promise<string> {
        const loaded = await this.specs.get(engineId);
        return loaded?.spec.install.primaryExecutable ?? "main";
    }

    /**
     * 多 executable 场景下，用当前主入口的 dirname + 各 executable 的
     * basename 反向推导全部路径。
     *
     * 这**不是**重新定位：只是拼接同目录同名可执行文件（ffmpeg/ffprobe
     * 的典型布局）。命中率不足时回退到仅 primary。
     */
    async rehydrateExecutables(
        engineId: string,
        handler: EngineRuntimeHandler,
        primaryPath: string,
        primaryName: string,
    ): Promise<ReadyRuntimeExecutables> {
        const loaded = await this.specs.get(engineId);
        if (!loaded) return { [primaryName]: primaryPath };

        const exes = loaded.spec.install.executables;
        if (exes.length <= 1) return { [primaryName]: primaryPath };

        if (handler.locateExecutables) {
            try {
                const named = await handler.locateExecutables({
                    systemPath: primaryPath,
                });
                return buildExecutablesMap(named, primaryPath, primaryName);
            } catch (error) {
                Logger.warn(
                    `[CodeRuntime] ${engineId} 重新计算 executables 失败：${errorMessage(error)}`,
                );
            }
        }
        return { [primaryName]: primaryPath };
    }

    /**
     * 断言引擎 ready；不可用时尽力自愈或回退系统运行时。
     */
    async assertReady(
        engineId: string,
        handler: EngineRuntimeHandler,
    ): Promise<ReadyRuntime> {
        const primaryName = await this.primaryExecutableName(engineId);
        const status = this.status.read(engineId);

        // ── 1a. 快速路径：executablePath 存在 ──
        if (status.state === "ready" && status.executablePath) {
            if (await pathExists(status.executablePath)) {
                const executables = await this.rehydrateExecutables(
                    engineId,
                    handler,
                    status.executablePath,
                    primaryName,
                );
                return {
                    engine: engineId,
                    executablePath: status.executablePath,
                    executables,
                    rootDir:
                        status.installedRoot ??
                        dirname(status.executablePath),
                };
            }
            Logger.warn(
                `[CodeRuntime] ${engineId} 状态 ready 但主可执行文件缺失：` +
                `${status.executablePath}；尝试磁盘自愈。`,
            );
        }

        // ── 1b. 兼容路径：installedRoot + primaryRel ──
        const rel = handler.getDefaultExecutableRelativePath(
            process.platform,
        );
        if (status.state === "ready" && status.installedRoot && rel) {
            const exePath = join(status.installedRoot, rel);
            if (await pathExists(exePath)) {
                this.status.write(engineId, { executablePath: exePath });
                const executables = await this.rehydrateExecutables(
                    engineId,
                    handler,
                    exePath,
                    primaryName,
                );
                return {
                    engine: engineId,
                    executablePath: exePath,
                    executables,
                    rootDir: status.installedRoot,
                };
            }
            Logger.warn(
                `[CodeRuntime] ${engineId} 状态 ready 但主可执行文件缺失：${exePath}；磁盘自愈。`,
            );
        }

        // ── 2. 磁盘自愈：直接查 rootDir ──
        const rootDir = codeRuntimeDir(engineId as CodeRuntimeEngineId);
        if (rel) {
            const exePath = join(rootDir, rel);
            if (await pathExists(exePath)) {
                this.status.write(engineId, {
                    state: "ready",
                    installedRoot: rootDir,
                    executablePath: exePath,
                    lastError: null,
                    phase: null,
                    message: null,
                });
                const executables = await this.rehydrateExecutables(
                    engineId,
                    handler,
                    exePath,
                    primaryName,
                );
                return {
                    engine: engineId,
                    executablePath: exePath,
                    executables,
                    rootDir,
                };
            }
        }

        // ── 3. 系统运行时兜底 ──
        const engineCfg = stableConfig().get("codeRuntime")?.engines?.[
            engineId
        ];
        const hasCustomArchive = Boolean(engineCfg?.archiveUrl?.trim());
        const hasDefaultArchive = handler.hasDefaultArchive(
            process.platform,
            process.arch,
        );
        if (
            status.state === "failed" ||
            status.state === "interrupted" ||
            (!hasCustomArchive && !hasDefaultArchive)
        ) {
            const systemRuntime = await this.resolveSystem(
                engineId,
                handler,
            );
            if (systemRuntime) return systemRuntime;
        }

        // ── 4. 收敛状态 ──
        if (status.state === "ready") {
            this.status.write(engineId, {
                state: "not_ready",
                installedRoot: null,
                executablePath: null,
                phase: null,
                message: "运行时文件缺失，需要重新安装。",
                progress: null,
            });
        }

        const latest: CodeRuntimeEngineStatus = this.status.read(engineId);
        const reason = latest.lastError
            ? ` 上次错误：${latest.lastError}`
            : "";
        throw new Error(
            `工具 [${engineId}] 尚未就绪（状态：${latest.state}）。${reason}`,
        );
    }
}
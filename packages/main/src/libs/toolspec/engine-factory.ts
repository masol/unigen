// packages/main/src/libs/toolspec/engine-factory.ts
//
// Tool Spec → EngineRuntimeHandler 适配器。
//
// 从 spec.install / detect / verify 转成 EngineRuntimeHandler 需要的
// 方法；多 executable 支持通过 `executables[]` 表达，定位环节对每个
// executable 独立处理。

import { stableConfig } from "$libs/store/stable.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import Logger from "electron-log/main.js";
import { execa } from "execa";
import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { findSystemExecutable } from "../coderuntime/system.js";
import type {
    EngineRuntimeHandler,
    InstallerContext,
    InstallerResult,
    PostExtractContext,
} from "../coderuntime/types.js";
import { fuzzyLocate } from "./fuzzy-locate.js";
import {
    msys2ApplyPostExtract,
    msys2BuildCommandArgs,
} from "./programmatic/bash.runtime.js";
import { installGimpWindows } from "./programmatic/gimp.runtime.js";
import { nodejsApplyPostExtract } from "./programmatic/nodejs.runtime.js";
import { pythonApplyPostExtract } from "./programmatic/python.runtime.js";
import type { PlatformMap, ToolSpec } from "./types.js";

export function pickPlatform<T>(
    map: PlatformMap<T> | undefined,
    platform: NodeJS.Platform,
    arch: NodeJS.Architecture,
): T | undefined {
    if (!map) return undefined;
    const composite = `${platform}-${arch}`;
    if (composite in map) return map[composite];
    if (platform in map) return map[platform];
    if ("default" in map) return map.default;
    return undefined;
}

function parseVersion(
    stdout: string,
    stderr: string,
    parser: string | undefined,
): string {
    switch (parser) {
        case "stdout":
            return stdout.trim();
        case "stderr":
            return stderr.trim();
        case "firstLineStderr":
            return (stderr || stdout).split(/\r?\n/)[0]?.trim() ?? "";
        case "firstLine":
        default:
            return (stdout || stderr).split(/\r?\n/)[0]?.trim() ?? "";
    }
}

async function pathExists(p: string): Promise<boolean> {
    return fs.access(p).then(
        () => true,
        () => false,
    );
}

export class SpecEngine implements EngineRuntimeHandler {
    readonly id: string;
    readonly isGithubArchive: boolean;

    /**
     * Windows setup.exe 等非归档安装器的执行入口。
     *
     * 只有 spec.install.postExtract 指定为安装器钩子、且当前平台是
     * win32 时才会挂载；其它情况为 undefined，Pipeline 走正常解压路径。
     */
    runInstaller?: (ctx: InstallerContext) => Promise<InstallerResult>;

    constructor(
        readonly spec: ToolSpec,
        readonly platform: NodeJS.Platform = process.platform,
        readonly arch: NodeJS.Architecture = process.arch,
    ) {
        this.id = spec.id;
        this.isGithubArchive = spec.install.isGithubArchive === true;

        if (
            spec.install.postExtract === "gimp-windows-installer" &&
            this.platform === "win32"
        ) {
            this.runInstaller = (ctx) => installGimpWindows(ctx);
        }
    }

    /**
     * 当前平台是否有内置归档。
     *
     * 只看 `install.archivePath`：`executables[].relativePath` 描述的是
     * 解压后执行文件的相对路径，与"是否有归档"是两回事（aria2 在
     * Linux/macOS 只有 relativePath、没有 archivePath）。
     */
    hasDefaultArchive(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): boolean {
        if (this.spec.install.strategy !== "download") return false;
        const archivePath = this.spec.install.archivePath;
        if (!archivePath) return false;
        const composite = `${platform}-${arch}`;
        return (
            composite in archivePath ||
            platform in archivePath ||
            "default" in archivePath
        );
    }

    async detectSystemExecutable(): Promise<string | null> {
        const detect = this.spec.detect;
        if (!detect) return null;
        const names = pickPlatform(
            detect.binaryNames,
            this.platform,
            this.arch,
        );
        if (!names || names.length === 0) return null;
        return findSystemExecutable({
            binaryNames: names,
            extraSearchDirs: detect.extraDirs,
            logLabel: this.spec.id,
        });
    }

    getMissingRuntimeMessage(): string {
        return (
            `未检测到可用的 ${this.spec.name} 运行时。` +
            `请安装 ${this.spec.name} 并加入 PATH 后重新启用，` +
            `或在 codeRuntime.engines.${this.spec.id}.archiveUrl 配置自定义下载源。`
        );
    }

    getDefaultArchiveUrls(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string[] | undefined {
        const base = this.spec.install.baseUrls;
        if (!base) return undefined;
        const path = pickPlatform(
            this.spec.install.archivePath,
            platform,
            arch,
        );
        if (!path) return undefined;

        const inChina = stableConfig().get("isChina");

        const bases =
            inChina && base.china && base.china.length > 0
                ? [...base.china, ...(base.official ?? [])]
                : (base.official ?? []);

        return bases
            .map((b) => b.trim())
            .filter(Boolean)
            .map((b) => `${b.replace(/\/+$/, "")}/${path}`);
    }

    /**
     * manual 策略：按当前地区选择浏览器下载页 URL。
     *
     * - 国内：china 优先，官方兜底；
     * - 非国内：官方优先，china 仅在官方缺失时兜底；
     * - 返回第一条非空 URL。
     */
    getManualDownloadUrl(
        _platform: NodeJS.Platform,
        _arch: NodeJS.Architecture,
    ): string | undefined {
        const manual = this.spec.install.manualDownloadUrls;
        if (!manual) return undefined;

        const official = (manual.official ?? [])
            .map((s) => s.trim())
            .filter(Boolean);
        const china = (manual.china ?? [])
            .map((s) => s.trim())
            .filter(Boolean);

        const inChina = stableConfig().get("isChina") === true;

        const candidates = inChina
            ? [...china, ...official]
            : official.length > 0
                ? official
                : china;

        return candidates[0];
    }

    getDefaultExecutableRelativePath(
        platform: NodeJS.Platform,
    ): string | undefined {
        const exe = this.spec.install.executables.find(
            (e) => e.name === this.spec.install.primaryExecutable,
        );
        if (!exe) return undefined;
        return pickPlatform(exe.relativePath, platform, this.arch);
    }

    getDefaultExtractStripPrefix(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string | undefined {
        const strip = pickPlatform(
            this.spec.install.stripPrefix,
            platform,
            arch,
        );
        return typeof strip === "string" ? strip : undefined;
    }

    getExtractAllowSymlinks(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): boolean {
        if (this.spec.install.postExtract === "nodejs-symlink-repair") {
            return platform !== "win32";
        }
        return (
            pickPlatform(this.spec.install.allowSymlinks, platform, arch) ??
            false
        );
    }

    getExpectedSha256(
        platform: NodeJS.Platform,
        arch: NodeJS.Architecture,
    ): string | undefined {
        return (
            pickPlatform(
                this.spec.install.expectedSha256,
                platform,
                arch,
            ) ?? undefined
        );
    }

    /**
     * 定位全部 executable。
     *
     * 三种场景：
     *   1. **系统运行时**（`ctx.systemPath` 非空）：
     *      - 匹配 basename 的项直接命中；
     *      - 其它项（如 ffprobe）用 `dirname(systemPath) + basename` 探测。
     *   2. **归档安装**（`ctx.rootDir` 非空）：
     *      - 先按约定路径检查；
     *      - 未命中且 `locate === "fuzzy"` 时使用模糊定位。
     *   3. **两者都没有**（理论不应出现）：返回空。
     */
    async locateExecutables(ctx: {
        rootDir?: string;
        systemPath?: string;
        signal?: AbortSignal;
    }): Promise<Record<string, string>> {
        const out: Record<string, string> = {};

        if (ctx.systemPath) {
            const srcMainBase = basename(ctx.systemPath);
            const srcDir = dirname(ctx.systemPath);
            for (const exe of this.spec.install.executables) {
                const rel = pickPlatform(
                    exe.relativePath,
                    this.platform,
                    this.arch,
                );
                if (!rel) continue;
                const base = basename(rel);
                if (base === srcMainBase) {
                    out[exe.name] = ctx.systemPath;
                    continue;
                }
                const candidate = join(srcDir, base);
                if (await pathExists(candidate)) {
                    out[exe.name] = candidate;
                }
            }
            return out;
        }

        if (!ctx.rootDir) return out;

        for (const exe of this.spec.install.executables) {
            if (ctx.signal?.aborted) return out;
            const rel = pickPlatform(
                exe.relativePath,
                this.platform,
                this.arch,
            );
            if (!rel) continue;

            const expected = join(ctx.rootDir, rel);
            if (await pathExists(expected)) {
                out[exe.name] = expected;
                continue;
            }

            const locateMode =
                exe.locate ?? this.spec.install.locate ?? "none";
            if (locateMode !== "fuzzy") continue;

            const located = await fuzzyLocate(
                ctx.rootDir,
                basename(rel),
                ctx.signal,
            );
            if (located) out[exe.name] = located;
        }
        return out;
    }

    /**
     * 兼容接口：定位主可执行文件。
     */
    async locateExecutable(ctx: {
        rootDir: string;
        signal?: AbortSignal;
    }): Promise<string | null> {
        const located = await this.locateExecutables(ctx);
        return located[this.spec.install.primaryExecutable] ?? null;
    }

    async applyPostExtract(ctx: PostExtractContext): Promise<void> {
        switch (this.spec.install.postExtract) {
            case "nodejs-symlink-repair":
                return nodejsApplyPostExtract(ctx);
            case "msys2-mirror":
                return msys2ApplyPostExtract(ctx);
            case "uv-python-install":
                return pythonApplyPostExtract(this.spec, ctx);
            case "gimp-windows-installer":
                // Windows 的 GIMP 在 Pipeline 的 runInstaller 分支中已完成；
                // 非 Windows 平台没有额外后处理。
                return;
            case "none":
            case undefined:
                return;
            default: {
                const unknown: never = this.spec.install.postExtract;
                throwUnprocessable(
                    `[toolspec] ${this.spec.id} 的 postExtract 钩子未知：${String(unknown)}`,
                );
            }
        }
    }

    /**
     * 构造「版本探测」实际要执行的命令。
     *
     * MSYS2 的 `msys2_shell.cmd` 不接受 `--version`；它需要
     * `-defterm -no-start -here -<env> -c "<cmd>"`。这里把 spec 的
     * `verify.argv`（如 `["--version"]`）装进 `bash -c` 里作为内层命令；
     * 非 MSYS2 直接返回原始 executable + argv。
     */
    async buildVerifyCommand(
        executablePath: string,
    ): Promise<{ executable: string; argv: string[] }> {
        if (this.isMsys2()) {
            const command = ["bash", ...this.spec.verify.argv].join(" ");
            const args = await msys2BuildCommandArgs(
                executablePath,
                command,
            );
            if (args) return { executable: executablePath, argv: args };
        }
        return {
            executable: executablePath,
            argv: [...this.spec.verify.argv],
        };
    }

    async verifyExecutable(
        executablePath: string,
        ctx: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<string> {
        const timeoutMs =
            ctx.timeoutMs ?? this.spec.verify.timeoutMs ?? 15_000;
        const { executable, argv } = await this.buildVerifyCommand(
            executablePath,
        );
        const result = await execa(executable, argv, {
            reject: false,
            windowsHide: true,
            timeout: timeoutMs,
            cancelSignal: ctx.signal,
        });
        if (result.exitCode !== 0) {
            throw new Error(
                `${this.spec.verify.argv.join(" ")} 失败：` +
                `${result.stderr || result.stdout || "未知错误"}`,
            );
        }
        const version = parseVersion(
            result.stdout ?? "",
            result.stderr ?? "",
            this.spec.verify.parser,
        );
        if (!version) {
            throw new Error(
                `${this.spec.verify.argv.join(" ")} 无输出`,
            );
        }
        Logger.log(`[toolspec] ${this.spec.id} 就绪：${version}`);
        return version;
    }

    /**
     * 若 spec 声明 `postExtract: "msys2-mirror"` 且当前平台是 Windows，
     * 该工具需要走 MSYS2 命令构造。
     */
    isMsys2(): boolean {
        return (
            this.spec.install.postExtract === "msys2-mirror" &&
            this.platform === "win32"
        );
    }

    async buildMsys2Args(
        executablePath: string,
        command: string,
    ): Promise<string[] | null> {
        if (!this.isMsys2()) return null;
        return msys2BuildCommandArgs(executablePath, command);
    }
}

/**
 * 从 spec 构造引擎。
 */
export function createEngineFromSpec(
    spec: ToolSpec,
): EngineRuntimeHandler {
    if (spec.install.strategy === "download") {
        if (
            !spec.install.baseUrls?.official?.length &&
            !spec.install.baseUrls?.china?.length
        ) {
            throwUnprocessable(
                `[toolspec] ${spec.id} 是 download 策略但没有任何 baseUrls`,
            );
        }
        if (!spec.install.archivePath) {
            throwUnprocessable(
                `[toolspec] ${spec.id} 是 download 策略但没有 install.archivePath`,
            );
        }
        if (spec.install.executables.length === 0) {
            throwUnprocessable(
                `[toolspec] ${spec.id} 是 download 策略但没有 install.executables`,
            );
        }
    }
    if (spec.install.strategy === "system") {
        if (!spec.detect) {
            throwUnprocessable(
                `[toolspec] ${spec.id} 是 system 策略但没有 detect 配置`,
            );
        }
    }
    if (spec.install.strategy === "manual") {
        const manual = spec.install.manualDownloadUrls;
        const hasOfficial = Boolean(
            manual?.official?.some((s) => s.trim().length > 0),
        );
        const hasChina = Boolean(
            manual?.china?.some((s) => s.trim().length > 0),
        );
        if (!hasOfficial && !hasChina) {
            throwUnprocessable(
                `[toolspec] ${spec.id} 是 manual 策略但没有 install.manualDownloadUrls`,
            );
        }
        if (spec.install.executables.length === 0) {
            throwUnprocessable(
                `[toolspec] ${spec.id} 是 manual 策略但没有 install.executables`,
            );
        }
    }
    return new SpecEngine(spec);
}

export { SpecEngine as _SpecEngine };

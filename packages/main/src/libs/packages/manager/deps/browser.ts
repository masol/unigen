// packages/main/src/libs/packages/manager/deps/browser.ts
//
// `||browser||` 依赖解析器。
//
// ── 本次改动 ──────────────────────────────────────────────
//
//   1. `npx ...` 的 env 里**注入 `npm_config_registry`**（isChina 时）。
//      原因：
//        · `npx puppeteer-downloader` 需要从 registry 拉包本体；
//        · 之前 env 只有 `PATH` 前置，没有 registry → isChina=true 时
//          `npx` 仍然走 `registry.npmjs.org`（官方源），与"isChina 走镜像"
//          的整体策略不一致；
//        · 与 `packages/manager/impl.ts` / `toolspec/tool-factory.ts` 共
//          用 `pickNpmRegistry()`，保证三处 npm 相关逻辑一致。
//      注：`puppeteer-downloader` 包本体走镜像只是"加速拉包"——包内部的
//          浏览器下载逻辑不在本文件负责，仍由其自身决定。
//
//   2. **保留**原有两条 Logger.debug —— 用来确认 resolver 是否被调。
//
//   3. **日志增强**：`执行` 那条日志末尾追加 `registry=<...>` 或
//      `registry=(官方源)`，便于排障"到底有没有走镜像"。

import { runCommand } from "$libs/coderuntime/tools/utils/exec.js";
import { stableConfig } from "$libs/store/stable.js";
import { pickNpmRegistry } from "$libs/toolspec/programmatic/npm-registry.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { resolveNpmPathForRead } from "../impl.js";
import type { DependencyContext, DependencyResolver } from "./types.js";

const PUPPETEER_DOWNLOADER_WIN_VERSION = "159.0.8154.107";

const BROWSER_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

const PUPPETEER_LIST_TIMEOUT_MS = 60_000;

function prependPath(prev: string, dirs: readonly string[]): string {
    const unique = dirs.filter((d) => !!d);
    if (unique.length === 0) return prev;
    const prefix = unique.join(delimiter);
    return prev ? `${prefix}${delimiter}${prev}` : prefix;
}

async function locateNpx(npmPath: string): Promise<string> {
    const dir = dirname(npmPath);
    const isWin = process.platform === "win32";
    const candidates = isWin
        ? [
            join(dir, "npx.cmd"),
            join(dir, "npx"),
            join(dir, "bin", "npx.cmd"),
        ]
        : [
            join(dir, "npx"),
            join(dir, "bin", "npx"),
        ];
    for (const c of candidates) {
        try {
            const st = await fs.stat(c);
            if (st.isFile()) return c;
        } catch {
            // 不存在：尝试下一个候选。
        }
    }
    throw new Error(
        `未在 ${dir} 下找到 npx（已检查 ${candidates.length} 个位置）。` +
        `请确认 nodejs 运行时安装完整；可在「运行时」页重新安装 / 修复。`,
    );
}

function buildInstallArgs(isChina: boolean): string[] {
    if (isChina) {
        const args = ["puppeteer-downloader"];
        if (process.platform === "win32") {
            args.push("--version", PUPPETEER_DOWNLOADER_WIN_VERSION);
        }
        args.push("--silent");
        return args;
    }
    return ["@puppeteer/browsers", "install", "chrome@stable"];
}

function extractPathFromInstallOutput(
    stdout: string,
): string | undefined {
    const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    if (lines.length === 0) return undefined;

    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;

        const m = line.match(/^\S+@\S+\s+(.+)$/);
        if (m) return m[1]!.trim();

        if (/^(?:\/|[A-Za-z]:[\\/])/.test(line)) {
            return line;
        }
    }

    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        const sp = line.indexOf(" ");
        if (sp > 0) {
            const rest = line.slice(sp + 1).trim();
            if (rest) return rest;
        }
    }

    return undefined;
}

function extractChromeFromListJson(raw: string): string | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (!Array.isArray(parsed)) return undefined;

    for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (r.browser === "chrome" && typeof r.path === "string") {
            return r.path;
        }
    }
    for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (typeof r.path === "string") return r.path;
    }
    return undefined;
}

async function assertRegularFile(path: string): Promise<void> {
    let st;
    try {
        st = await fs.stat(path);
    } catch (error) {
        throw new Error(
            `浏览器路径不存在：${path}` +
            (error instanceof Error ? `（${error.message}）` : ""),
            {
                cause: error
            }
        );
    }
    if (!st.isFile()) {
        throw new Error(
            `浏览器路径不是普通文件：${path}（isFile=false；` +
            `它可能是目录 —— 请确认下载输出指向可执行文件）`,
        );
    }
}

function truncate(text: string, max: number): string {
    if (text.length <= max) return text;
    return `${text.slice(0, max)}…（长度 ${text.length} 截断）`;
}

export const browserResolver: DependencyResolver = {
    key: "browser",
    async resolve(ctx: DependencyContext): Promise<string> {
        // ✨ 诊断：这一条出现 = `#finalizeEnv` 真的触发了 `||browser||` 解析。
        //   若 grep `[packages:deps:browser] resolve 被调用` 查不到而
        //   `#finalizeEnv 准备解析` 也查不到 → 断层仍在 ensure.ts。
        Logger.debug(
            `[packages:deps:browser] resolve 被调用: ` +
            `spec.id="${ctx.spec.id}", platform=${process.platform}`,
        );

        const npm = await resolveNpmPathForRead(ctx.spec);
        if (!npm) {
            throw new Error(
                `解析 ||browser|| 依赖失败：nodejs 运行时未就绪（拿不到 npm）。` +
                `请先在「运行时」页启用并完成 nodejs 安装。`,
            );
        }
        Logger.debug(
            `[packages:deps:browser] npm=${npm}, nodejs 运行时已就绪`,
        );

        const npx = await locateNpx(npm);
        const nodeDir = dirname(npm);

        const isChina = !!stableConfig().get("isChina");

        // ── env 构造 ──
        //
        // 关键点：
        //   1. 必须前置 `dirname(npm)` 于 PATH —— npx 内部会 `spawn node`；
        //   2. **必须**注入 `npm_config_registry`（isChina 时）——
        //      否则 `npx puppeteer-downloader` 会走官方源拉包本体；
        //      这是 isChina=true 分支"看起来没走镜像"的直接原因。
        //   3. 用户显式设置 `process.env.npm_config_registry` 时优先用它。
        const registry = pickNpmRegistry({
            explicit: process.env.npm_config_registry
        });
        const env: NodeJS.ProcessEnv = {
            ...process.env,
            PATH: prependPath(process.env.PATH ?? "", [
                nodeDir,
                join(nodeDir, "bin"),
            ]),
        };
        if (registry) env.npm_config_registry = registry;

        const args = buildInstallArgs(isChina);

        ctx.onProgress?.({
            phase: "resolving-deps",
            message: isChina
                ? `正在下载浏览器（puppeteer-downloader${process.platform === "win32"
                    ? ` @ ${PUPPETEER_DOWNLOADER_WIN_VERSION}`
                    : ""
                }）…`
                : `正在下载浏览器（@puppeteer/browsers install chrome@stable）…`,
            progress: 78,
        });

        // ⬇️ 日志增强：显式标注 registry，便于排查"到底走没走镜像"。
        //    registry 为空 → `npx` 走 npm 内置默认（官方源）。
        Logger.info(
            `[packages:deps:browser] 执行 ${npx} ${args.join(" ")} ` +
            `(isChina=${isChina}, nodeDir=${nodeDir}, ` +
            `registry=${registry ?? "（官方源）"})`,
        );
        const result = await runCommand({
            executable: npx,
            args,
            cwd: process.cwd(),
            env,
            timeoutMs: BROWSER_DOWNLOAD_TIMEOUT_MS,
            stdin: "ignore",
        });

        if (ctx.signal?.aborted) {
            throw new Error("浏览器下载已取消。");
        }

        if (result.exit_code !== 0) {
            const detail = (result.stderr || result.stdout).trim();
            throw new Error(
                `浏览器下载命令失败（exit=${result.exit_code}，cmd=${npx} ${args.join(" ")}）：` +
                (detail || "无输出"),
            );
        }

        let browserPath = extractPathFromInstallOutput(result.stdout);
        if (!browserPath && !isChina) {
            Logger.warn(
                `[packages:deps:browser] install 输出无法解析路径，` +
                `尝试 @puppeteer/browsers list --json 兜底。` +
                `stdout=${truncate(result.stdout, 300)}`,
            );
            const listed = await runCommand({
                executable: npx,
                args: ["@puppeteer/browsers", "list", "--json"],
                cwd: process.cwd(),
                env,
                timeoutMs: PUPPETEER_LIST_TIMEOUT_MS,
                stdin: "ignore",
            });
            if (listed.exit_code === 0) {
                browserPath = extractChromeFromListJson(listed.stdout);
            }
        }

        if (!browserPath) {
            throw new Error(
                `无法从浏览器下载命令输出解析路径。` +
                `stdout=${truncate(result.stdout, 600)}，` +
                `stderr=${truncate(result.stderr, 300)}`,
            );
        }

        await assertRegularFile(browserPath);

        Logger.info(
            `[packages:deps:browser] 浏览器就绪：${browserPath}`,
        );
        return browserPath;
    },
};
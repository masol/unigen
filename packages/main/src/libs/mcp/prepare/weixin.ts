// packages/main/src/libs/mcp/prepare/weixin.ts
//
// weixin-mcp 前置策略：
//   1. 检查 `~/.weixin-mcp/accounts/*.json` 是否存在（fast-glob）；
//   2. 存在 → 直接返回；
//   3. 否则按「主进程一致的解析方式 + 强制走 weixin-login 这个 bin」拿可执行路径：
//        - catalog 声明了 `install.via === "manager"` → appLife.packages 确保；
//        - **优先使用 weixin-login 作为 executable**（若 catalog 的
//          `install.executable` 是 `weixin-mcp`，用 `weixin-login` 覆盖；
//          若 `executableMap` 里本平台有值，取那个替代 `weixin-login`）；
//        - 解析失败 → 抛出明确错误（不盲目 spawn）。
//   4. 启动 weixin-login（脚本，靠 shebang 或 shell 执行），流式读取二维码；
//   5. 二维码出现 → 立刻把它**渲染为 PNG data URL**，交给 UI 用内联
//      <img> 展示（不再用等宽字符代码块——那是给终端用的，微信扫码器
//      识别不了「█▀▄」字符）；
//   6. 取消/超时 → 杀进程 + 报警 + 抛错；
//   7. 确认后等待进程正常退出（带超时）。
//
// ── 为什么强制走 weixin-login ────────────────────────────────
//   该 npm 包会同时提供 `weixin-login` 与 `weixin-mcp` 两个 bin。
//   catalog 的 `install.executable` 若被误写为 `weixin-mcp`，`ensureWithSpec`
//   会把可执行路径解析到 weixin-mcp —— 而我们的策略要跑的是登录流程
//   （weixin-login）。两者语义不同，绝不能混。故这里**在策略里硬定**。

import { acquireProjectWithNull } from "$libs/project/acquire.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import fg from "fast-glob";
import { pathExists } from "fs-extra";
import { homedir } from "node:os";
import { join } from "node:path";
import { isCatalogWeb } from "../catalog/index.js";
import { getCatalogEntry } from "../catalog/store.js";
import { notifyMcpWarning } from "../notify.js";
import { extractQrMatrix, renderQrMatrixToPngDataUrl } from "./qr.js";
import { runProcess } from "./run-process.js";
import type {
    McpPrepareContext,
    McpPrepareQr,
    McpPrepareStrategy,
} from "./types.js";

const ACCOUNTS_DIR = join(homedir(), ".weixin-mcp", "accounts");
const LOGIN_BIN_NAME = "weixin-login"; // ← 关键：本策略要跑的 bin 名称
const QR_APPEAR_TIMEOUT_MS = 30_000; // 等待二维码出现
const LOGIN_FINISH_TIMEOUT_MS = 180_000; // 用户确认后等待登录完成

async function hasAccounts(): Promise<boolean> {
    if (!(await pathExists(ACCOUNTS_DIR))) return false;
    const files = await fg("*.json", {
        cwd: ACCOUNTS_DIR,
        absolute: true,
        onlyFiles: true,
    });
    return files.length > 0;
}

/**
 * 解析 weixin-login 可执行路径（与主进程一致的安装通道，但**强制登录入口**）。
 *
 * 做法：
 *   1. 拿 weixin-mcp 的 catalog entry；`install.via === "manager"` 才走本函数；
 *   2. 计算"本平台登录入口名"：
 *        - `executableMap[platform]` 若存在 → 取之作为**登录入口**（允许平台
 *          差异化命名，比如 Windows 上是 `weixin-login.cmd`）；
 *        - 否则使用常量 `weixin-login`；
 *   3. **不用** `install.executable`（那可能是 `weixin-mcp`），把
 *      上面算出来的登录入口**作为 `executable`** 传给 `ensureWithSpec`：
 *        - `ensureWithSpec` 幂等；同名 package 不会重装，仅做路径解析；
 *        - 拿到的 `status.executablePath` 一定指向 `weixin-login`。
 */
async function resolveWeixinLoginCommand(): Promise<{
    command: string;
    args: string[];
}> {
    const entry = await getCatalogEntry("weixin-mcp");
    if (!entry || isCatalogWeb(entry)) {
        throw new Error(
            `[MCP-Prepare][weixin] catalog 缺少 weixin-mcp 条目，` +
            `无法解析 weixin-login 可执行路径。`,
        );
    }

    const install = entry.install;
    if (!install || install.via !== "manager") {
        throw new Error(
            `[MCP-Prepare][weixin] weixin-mcp 的 catalog install 通道不是 ` +
            `manager（当前=${install?.via ?? "未声明"}），暂不支持。`,
        );
    }

    // 本平台登录入口名：允许 catalog 用 executableMap 做平台差异化；
    // 否则回落常量 weixin-login。
    const platformLoginExecutable =
        install.executableMap?.[process.platform] ?? LOGIN_BIN_NAME;

    Logger.debug(
        `[MCP-Prepare][weixin] 解析登录入口: ` +
        `install.executable=${install.executable ?? "(未声明)"}, ` +
        `platformLoginExecutable=${platformLoginExecutable}, ` +
        `platform=${process.platform}`,
    );

    // 用"登录入口名"强制覆盖 executable，让 ensureWithSpec 解析到 weixin-login，
    // 而不是 catalog 里写的 weixin-mcp（若写了的话）。
    const status = await appLife.packages.ensureWithSpec({
        id: entry.id,
        name: entry.name,
        manager: install.manager,
        package: install.package,
        executable: platformLoginExecutable,
        timeoutMs: 0,
        description: entry.description,
        ...(entry.env ? { env: entry.env } : {}),
    });

    if (status.status !== "ready" || !status.executablePath) {
        const detail =
            status.status === "failed" ? status.error : status.status;
        throw new Error(
            `[MCP-Prepare][weixin] weixin-login 可执行路径解析失败: ${detail}`,
        );
    }

    Logger.debug(
        `[MCP-Prepare][weixin] weixin-login 解析结果: ` +
        `${status.executablePath}`,
    );

    return {
        command: status.executablePath,
        args: entry.argvTemplate ?? [],
    };
}

/**
 * 请求用户确认扫码。
 *
 * 复用 `user_confirm`（clarify 通道）：
 *   - 用户点“确定” → true → 继续等待登录退出；
 *   - 取消 / 关闭 / 超时 → false → 杀进程 + 报警 + 抛错。
 *
 * ✨ 二维码展示策略：
 *   - 若 `qr.imageDataUrl` 存在 → 用 markdown `![](data:image/png;base64,...)`
 *     内联渲染图片（微信 / 手机相机可直接扫）；
 *   - 否则落到等宽字符代码块的兜底（极模式：图片生成失败 / 使用方把
 *     `RenderQrOptions` 关掉）。
 */
async function confirmScan(
    ctx: McpPrepareContext,
    qr: McpPrepareQr,
): Promise<boolean> {
    const prj = ctx.prj ?? acquireProjectWithNull();
    if (!prj) {
        Logger.warn(`[MCP-Prepare][weixin] 无项目上下文，无法弹窗确认扫码。`);
        return false;
    }

    const body = qr.imageDataUrl
        ? [
            "请使用微信扫描下方二维码完成登录，并发送一条消息，完成后点击「确定」。",
            "",
            `![微信登录二维码](${qr.imageDataUrl})`,
        ].join("\n")
        : [
            "请使用微信扫描下方二维码完成登录，完成后点击「确定」。",
            "",
            "```",
            qr.matrix.join("\n"),
            "```",
        ].join("\n");

    const { user_confirm } = await import("$libs/utils/ui/confirm.js");
    try {
        return await user_confirm(prj, {
            markdown: true,
            message: body,
            title: "微信 MCP — 扫码登录",
            confirmLabel: "我已完成扫码",
            cancelLabel: "取消",
        });
    } catch (e) {
        Logger.warn(
            `[MCP-Prepare][weixin] 弹窗确认异常（按取消处理）: ` +
            `${e instanceof Error ? e.message : String(e)}`,
        );
        return false;
    }
}

async function waitWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
): Promise<{ timedOut: boolean; value?: T }> {
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
    }, timeoutMs);
    const value = await promise.finally(() => clearTimeout(timer));
    return { timedOut, value };
}

export const weixinPrepareStrategy: McpPrepareStrategy = {
    id: "weixin-mcp",

    match(serverId: string): boolean {
        return serverId === "weixin-mcp";
    },

    async prepare(ctx: McpPrepareContext): Promise<void> {
        if (await hasAccounts()) {
            Logger.debug(`[MCP-Prepare][weixin] 账号文件已存在，跳过登录。`);
            return;
        }

        const { command, args } = await resolveWeixinLoginCommand();
        Logger.info(
            `[MCP-Prepare][weixin] 账号文件缺失，启动扫码登录: ` +
            `${command}${args.length ? ` ${args.join(" ")}` : ""}`,
        );

        // 二维码出现前，允许用户取消的等待窗口用“二维码出现”驱动。
        let qrResolve: ((qr: McpPrepareQr) => void) | undefined;
        const qrAppeared = new Promise<McpPrepareQr>((resolve) => {
            qrResolve = resolve;
        });

        let exitTail = "";
        const proc = runProcess({
            command,
            env: undefined, // ← 现在 undefined 表示"直接 process.env"（与主进程一致）
            cwd: ctx.cwd,
            onAccumulated: (plainText) => {
                if (!qrResolve) return;
                const matrix = extractQrMatrix(plainText);
                if (matrix.length === 0) return;

                Logger.debug(
                    `[MCP-Prepare][weixin] 二维码已出现，共 ${matrix.length} 行。`,
                );
                // 立即把矩阵渲染为 PNG data URL —— 后续 confirmScan 优先
                // 用它做内联 img 展示，扫码可靠性比等宽字符代码块高。
                const imageDataUrl = renderQrMatrixToPngDataUrl(matrix);
                const r = qrResolve;
                qrResolve = undefined;
                r({ matrix, ...(imageDataUrl ? { imageDataUrl } : {}) });
            },
            onExit: ({ tail }) => {
                exitTail = tail;
            },
        });

        // 进程提前退出（可能已扫码成功，或 weixin-login 异常）
        const earlyExit = proc.exited.then(() => "exit" as const);

        // 等待二维码出现 / 进程退出 / 二维码出现超时
        const qrOutcome = await Promise.race([
            qrAppeared.then((qr) => ({ kind: "qr" as const, qr })),
            earlyExit.then(() => ({ kind: "exit" as const })),
            new Promise<{ kind: "timeout" }>((resolve) =>
                setTimeout(
                    () => resolve({ kind: "timeout" as const }),
                    QR_APPEAR_TIMEOUT_MS,
                ),
            ),
        ]);

        if (qrOutcome.kind === "exit") {
            if (await hasAccounts()) {
                Logger.info(
                    `[MCP-Prepare][weixin] 进程提前退出，但账号文件已就绪，视为成功。`,
                );
                return;
            }
            const msg =
                `微信 MCP 登录进程在二维码出现前异常退出，` +
                `且未生成账号文件。` +
                (exitTail ? `\n--- 输出尾部 ---\n${exitTail}` : "");
            await notifyMcpWarning(ctx.serverId, msg);
            await proc.kill();
            throw new Error(msg);
        }

        if (qrOutcome.kind === "timeout") {
            const msg = `微信 MCP 登录超时：等待二维码超过 ${QR_APPEAR_TIMEOUT_MS}ms。`;
            await notifyMcpWarning(ctx.serverId, msg);
            await proc.kill();
            throw new Error(msg);
        }

        // 二维码已出现 → 请求用户确认
        const confirmed = await confirmScan(ctx, qrOutcome.qr);
        if (!confirmed) {
            const msg = "用户取消扫码登录，已终止微信 MCP 前置进程。";
            await notifyMcpWarning(ctx.serverId, msg);
            await proc.kill();
            throw new Error(`[MCP-Prepare][weixin] ${msg}`);
        }

        // 用户确认 → 等待进程正常退出（带超时）
        const exitResult = await waitWithTimeout(
            proc.exited,
            LOGIN_FINISH_TIMEOUT_MS,
        );

        if (exitResult.timedOut) {
            const msg =
                `微信 MCP 登录超时：确认扫码后超过 ` +
                `${LOGIN_FINISH_TIMEOUT_MS}ms 仍未完成。`;
            await notifyMcpWarning(ctx.serverId, msg);
            await proc.kill();
            throw new Error(msg);
        }

        // 进程已退出。核对退出码 + 账号文件是否落盘。
        const { code, signal } = exitResult.value ?? { code: null, signal: null };
        const okExit = code === 0 && (await hasAccounts());
        if (!okExit) {
            const accountsReady = await hasAccounts();
            const msg =
                `微信 MCP 登录未成功（code=${code ?? "?"}, ` +
                `signal=${signal ?? "-"}，账号文件${accountsReady ? "已" : "未"}生成）。` +
                (exitTail ? `\n--- 输出尾部 ---\n${exitTail}` : "");
            await notifyMcpWarning(ctx.serverId, msg);
            throw new Error(msg);
        }

        Logger.info(`[MCP-Prepare][weixin] 扫码登录成功，账号文件已就绪。`);
    },
};
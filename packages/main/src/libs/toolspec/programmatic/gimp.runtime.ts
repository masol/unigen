// packages/main/src/libs/toolspec/programmatic/gimp.runtime.ts
//
// GIMP Windows setup.exe 安装器支持：
//   - 运行安装程序（显示用户界面，等待用户完成）；
//   - 探测常见安装目录中的 gimp-console-*.exe / gimp-*.exe；
//   - 返回真实可执行文件路径，由 Pipeline 持久化到状态（status.executablePath）。
//
// 为什么需要独立文件：
//   安装器行为（运行 exe + 探测路径）无法用 JSON argv 模板表达；且
//   GIMP Windows 是该流程的唯一消费者，按 postExtract 钩子分派。

import Logger from "electron-log/main.js";
import { execa } from "execa";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import type {
    InstallerContext,
    InstallerResult,
} from "../../coderuntime/types.js";

async function pathExists(p: string): Promise<boolean> {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

function throwAborted(): never {
    const err = new Error("GIMP 安装已被取消。");
    err.name = "AbortError";
    throw err;
}

/**
 * 候选安装目录（Windows）。
 *
 * 默认安装路径通常是 `C:\Program Files\GIMP 3\bin`；但不同小版本 /
 * 用户自定义路径可能略有差异，这里用一组常见目录兜底探测。
 */
function candidateInstallDirs(): string[] {
    const out: string[] = [];
    const roots = [
        process.env.ProgramFiles,
        process.env["ProgramFiles(x86)"],
        process.env.LOCALAPPDATA
            ? join(process.env.LOCALAPPDATA, "Programs")
            : undefined,
    ].filter((v): v is string => Boolean(v));

    const products = ["GIMP 3", "GIMP 3.2", "GIMP 3.0"];
    for (const root of roots) {
        for (const product of products) {
            out.push(join(root, product, "bin"));
            out.push(join(root, product));
        }
    }

    // 环境变量异常时的绝对兜底。
    out.push(
        "C:\\Program Files\\GIMP 3\\bin",
        "C:\\Program Files\\GIMP 3.2\\bin",
        "C:\\Program Files\\GIMP 3.0\\bin",
        "C:\\Program Files (x86)\\GIMP 3\\bin",
    );

    const seen = new Set<string>();
    return out.filter((dir) => {
        const key = dir.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

const CONSOLE_RE = /^gimp-console(?:-\d+(?:\.\d+)*)?\.exe$/i;
const MAIN_RE = /^gimp(?:-\d+(?:\.\d+)*)?\.exe$/i;

async function findInDir(dir: string): Promise<string | null> {
    let entries: string[];
    try {
        const read = await fs.readdir(dir, { withFileTypes: true });
        entries = read
            .filter((e) => e.isFile())
            .map((e) => e.name);
    } catch {
        return null;
    }

    const consoleNames = entries
        .filter((name) => CONSOLE_RE.test(name))
        .sort()
        .reverse();
    const mainNames = entries
        .filter((name) => MAIN_RE.test(name) && !CONSOLE_RE.test(name))
        .sort()
        .reverse();

    // 优先 console 版本：Windows 上批处理需要稳定捕获 stdout/stderr。
    for (const name of [...consoleNames, ...mainNames]) {
        const full = join(dir, name);
        if (await pathExists(full)) return full;
    }
    return null;
}

async function findGimpExecutable(): Promise<string | null> {
    for (const dir of candidateInstallDirs()) {
        const found = await findInDir(dir);
        if (found) return found;
    }
    return null;
}

export async function installGimpWindows(
    ctx: InstallerContext,
): Promise<InstallerResult> {
    if (ctx.signal?.aborted) throwAborted();

    Logger.log(
        `[toolspec:gimp] 启动 Windows 安装程序：${ctx.savePath}（请用户在窗口中完成安装）`,
    );

    const result = await execa(ctx.savePath, [], {
        reject: false,
        windowsHide: false,
        stdio: "ignore",
        cancelSignal: ctx.signal,
    });

    if (ctx.signal?.aborted) throwAborted();

    if (result.exitCode !== 0 && result.exitCode !== null) {
        Logger.warn(
            `[toolspec:gimp] 安装程序退出码 ${result.exitCode}；仍尝试探测安装路径。`,
        );
    }

    const executablePath = await findGimpExecutable();
    if (!executablePath) {
        throw new Error(
            `GIMP 安装程序已结束，但未在常见目录中找到 gimp 可执行文件。` +
            `请确认已完成安装，或手动将 GIMP 加入 PATH 后重试。`,
        );
    }

    Logger.log(`[toolspec:gimp] 已检测到 GIMP 可执行文件：${executablePath}`);
    return {
        executablePath,
        executables: { gimp: executablePath },
        rootDir: dirname(executablePath),
    };
}
// packages/main/src/libs/packages/spec.ts
//
// PackageSpec 加载器：从 `<userData>/packages/*.json` 读取。
//
// 与 `toolspec/loader.ts` 的差异（刻意的）：
//   - 只支持 external，一期不提供内建 programmatic —— 因为内建清单应由
//     该二次管理器的使用者（MCP）自己维护；主进程只提供“机制”；
//   - 校验更严：id 强匹配文件名、manager 必须已实现、package 必填、
//     executable 必填；允许的“忽略未知字段”以保持向前兼容；
//   - 不做热加载：MCP 在启动前读一次即可；如需热更新，重新加载 phase 是
//     “重启 MCP”；不需要长驻监视。

import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import type { PackageSpec } from "./types.js";
import { PACKAGE_MANAGER_IDS } from "./types.js";

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** 单个 JSON 的校验；失败抛错（调用方决定是否跳过）。 */
export function assertPackageSpec(
    raw: unknown,
    origin: string,
): asserts raw is PackageSpec {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`${origin}: 顶层必须是 object`);
    }
    const spec = raw as Record<string, unknown>;
    if (typeof spec.id !== "string" || !ID_PATTERN.test(spec.id)) {
        throw new Error(
            `${origin}: "id" 必须匹配 /^[a-z0-9][a-z0-9._-]*$/`,
        );
    }
    if (typeof spec.name !== "string" || !spec.name.trim()) {
        throw new Error(`${origin}: "name" 必须是非空字符串`);
    }
    if (
        typeof spec.manager !== "string" ||
        !(PACKAGE_MANAGER_IDS as readonly string[]).includes(spec.manager)
    ) {
        throw new Error(
            `${origin}: "manager" 必须是 ${PACKAGE_MANAGER_IDS.join(" | ")} 之一`,
        );
    }
    if (typeof spec.package !== "string" || !spec.package.trim()) {
        throw new Error(`${origin}: "package" 必须是非空字符串`);
    }
    if (
        typeof spec.executable !== "string" ||
        !/^[A-Za-z0-9._-]+$/.test(spec.executable)
    ) {
        throw new Error(
            `${origin}: "executable" 必须是非空、只含安全字符的文件名`,
        );
    }
    if (spec.argvTemplate !== undefined) {
        if (
            !Array.isArray(spec.argvTemplate) ||
            !spec.argvTemplate.every((s) => typeof s === "string")
        ) {
            throw new Error(`${origin}: "argvTemplate" 必须是 string[]`);
        }
    }
    if (
        spec.timeoutMs !== undefined &&
        (typeof spec.timeoutMs !== "number" || spec.timeoutMs < 0)
    ) {
        throw new Error(`${origin}: "timeoutMs" 必须是非负数（0=不超时）`);
    }
    if (
        spec.managerPath !== undefined &&
        (typeof spec.managerPath !== "string" || !spec.managerPath.trim())
    ) {
        throw new Error(`${origin}: "managerPath" 必须是非空字符串`);
    }
}

/**
 * 从 `<rootDir>/*.json` 加载全部 PackageSpec。
 *
 * 跳过坏文件（warn），不跳过“目录整体不存在”（返回空数组）——
 * 空清单对 MCP 是合法状态（“没装任何软件”）。
 */
export async function loadPackageSpecs(
    rootDir: string,
): Promise<Map<string, PackageSpec>> {
    const out = new Map<string, PackageSpec>();
    let entries: import("node:fs").Dirent[];
    try {
        entries = await fs.readdir(rootDir, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            Logger.log(
                `[packages] 目录 ${rootDir} 不存在，视为空清单。`,
            );
            return out;
        }
        throw error;
    }

    const files = entries
        .filter(
            (e) =>
                e.isFile() && e.name.toLowerCase().endsWith(".json"),
        )
        .map((e) => join(rootDir, e.name))
        .sort();

    for (const file of files) {
        try {
            const raw = await fs.readFile(file, "utf8");
            const parsed = JSON.parse(raw) as unknown;
            assertPackageSpec(parsed, file);
            const expected = `${parsed.id}.json`;
            if (expected !== file.split(/[\\/]/).pop()) {
                throw new Error(
                    `${file}: 文件名必须与 id 一致（期望 ${expected}）`,
                );
            }
            if (out.has(parsed.id)) {
                throw new Error(`${file}: 已存在同 id 的定义`);
            }
            out.set(parsed.id, parsed);
        } catch (error) {
            Logger.warn(
                `[packages] 跳过无效定义 ${file}：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    Logger.log(`[packages] 已加载 ${out.size} 个软件包定义（root=${rootDir}）。`);
    return out;
}

/** 单独读取一个 spec；resolve 阶段不要每次 load 全部。 */
export async function loadPackageSpecById(
    rootDir: string,
    id: string,
): Promise<PackageSpec | null> {
    if (!ID_PATTERN.test(id)) return null;
    const file = join(rootDir, `${id}.json`);
    try {
        const raw = await fs.readFile(file, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        assertPackageSpec(parsed, file);
        if (parsed.id !== id) {
            throw new Error(`${file}: 文件名与 id 不一致`);
        }
        return parsed;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

/** 用于在 `ensure` 失败时提示“spec 在哪”：帮助用户手工补 JSON。 */
export function packageSpecDirHint(rootDir: string): string {
    return dirname(join(rootDir, "x.json"));
}
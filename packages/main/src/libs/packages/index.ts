// packages/main/src/libs/packages/index.ts
//
// 对外入口。给 MCP 服务 / 前端 UI 用。
//
// 用法（MCP 侧）：
//   const mgr = await getPackageManager();
//   const status = await mgr.ensure("jq");
//   if (status.status === "ready") await execa(status.executablePath, [...]);
//
// 启动顺序：主进程启动时 initPackages() 一次，把全部 spec 与 state 加载完。
// 之后再调用任何 API 都不需要再 load。

import { codeRuntimePackagesRoot } from "$libs/utils/sys/dir.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { PackageManager } from "./manager/manager.js";
import { assertPackageSpec, loadPackageSpecs } from "./spec.js";
import { PackageStateStore } from "./store.js";
import type { PackageSpec, PackageStatus } from "./types.js";

function specRoot(): string {
    // spec 与 `stableConfig` 无关；统一放 `<userData>/packages/`。
    // 与“运行时”目录区分：这是“用户可编辑的 JSON”，不是“应用素材”。
    return join(process.env.UNIGEN_PACKAGES_DIR ?? "", "packages");
}

function stateFile(): string {
    // `<userData>/runtime/code/packages/_state.json`。
    //
    // 不要再用非法 id 作“路径占位符”：`codeRuntimePackageRoot` 会走
    // `sanitizePkgId` 校验，传 `_` 只会在启动时反复打出非法 id 日志。
    // 这里 `_state.json` 是**文件**，不经过 id 校验，直接用包集合根目录拼接。
    return codeRuntimePackagesRoot("_state.json");
}

/**
 * 全局宿主的生命周期与初始化职责。
 *
 * 与 `ProjectManager` 一样，单例通过 `Symbol.for` 挂在 `globalThis` 上，
 * 避免模块热重载 / 多 chunk 各自 new 出一份；注销钩子由宿主自己注册。
 */
class PackageHost {
    readonly state: PackageStateStore;
    readonly manager: PackageManager;
    #initPromise: Promise<PackageManager> | null = null;
    #hooksRegistered = false;

    constructor() {
        this.state = new PackageStateStore(stateFile());
        this.manager = new PackageManager(new Map(), this.state);
        this.#registerHooks();
    }

    #registerHooks(): void {
        if (this.#hooksRegistered) return;
        this.#hooksRegistered = true;
        appLife.beforeQuit.tapPromise("PackageManager", async () => {
            await this.state.flush();
        });
    }

    /**
     * 主进程启动时调用一次；幂等。
     *
     * 加载失败不抛（只需 warn + 空外部清单）；内建表仍可工作。
     */
    init(): Promise<PackageManager> {
        if (!this.#initPromise) {
            this.#initPromise = (async () => {
                await this.state.load();
                let specs: Map<string, PackageSpec> = new Map();
                try {
                    specs = await loadPackageSpecs(specRoot());
                } catch (error) {
                    Logger.error(
                        `[packages] 加载包定义失败（按空清单处理）：${error instanceof Error ? error.message : String(error)}`,
                    );
                }
                this.manager.replaceSpecs(specs);
                Logger.log(
                    `[packages] 初始化完成：${specs.size} 个外部软件定义（root=${specRoot()}）。`,
                );
                return this.manager;
            })().catch((error) => {
                Logger.error(
                    `[packages] 初始化失败，保留内建表并使用空外部清单：${error instanceof Error ? error.message : String(error)}`,
                );
                this.manager.replaceSpecs(new Map());
                return this.manager;
            });
        }
        return this.#initPromise;
    }

    /** 强制重扫外部定义（用于 UI 的“刷新定义”按钮 / 上传 JSON 后）。 */
    async reload(): Promise<PackageManager> {
        const mgr = await this.init();
        const specs = await loadPackageSpecs(specRoot());
        mgr.replaceSpecs(specs);
        return mgr;
    }

    /** 进程退出 / 测试清理：刷状态缓存。 */
    async dispose(): Promise<void> {
        await this.state.flush();
        this.#initPromise = null;
    }
}

const HOST_KEY = Symbol.for("unigen.singleton.packageHost");
const globalStore = globalThis as unknown as Record<
    symbol,
    PackageHost | undefined
>;
const host: PackageHost = (globalStore[HOST_KEY] ??= new PackageHost());

/** 全局管理器实例；外部可直接持有，但推荐通过 `getPackageManager()` 获取。 */
export const packageManager: PackageManager = host.manager;

export function initPackages(): Promise<PackageManager> {
    return host.init();
}

export async function reloadPackages(): Promise<PackageManager> {
    return host.reload();
}

export async function getPackageManager(): Promise<PackageManager> {
    return host.init();
}

/** 进程退出前调用：把状态未 flush 的部分落盘。 */
export async function disposePackages(): Promise<void> {
    await host.dispose();
}

// ── 便捷 API（MCP 侧可直接 import 这些，不必先拿 manager） ───

export async function packagesEnsure(id: string) {
    return (await getPackageManager()).ensure(id);
}

export async function packagesResolve(id: string) {
    return (await getPackageManager()).resolve(id);
}

export async function packagesExec(
    id: string,
    options?: Parameters<PackageManager["exec"]>[1],
) {
    return (await getPackageManager()).exec(id, options);
}

export async function packagesUninstall(id: string) {
    return (await getPackageManager()).uninstall(id);
}

export async function packagesList() {
    return (await getPackageManager()).snapshot();
}

export async function packagesListStatus(
    options?: Parameters<PackageManager["listStatus"]>[0],
) {
    return (await getPackageManager()).listStatus(options);
}

export async function packagesListInstalled() {
    return packagesListStatus({ installedOnly: true });
}

/**
 * 校验用户上传的 JSON，落盘为外部 spec，然后立即 ensure 安装。
 *
 * 说明：成功写入后即使安装失败也保留定义文件，方便用户修正后重试。
 */
export async function installPackageFromJson(
    json: string,
): Promise<{ id: string; status: PackageStatus }> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(json) as unknown;
    } catch (error) {
        throw new Error(
            `包定义 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
            {
                cause: error
            }
        );
    }

    assertPackageSpec(parsed, "uploaded package spec");
    const spec: PackageSpec = parsed;

    const root = specRoot();
    await fs.mkdir(root, { recursive: true });
    const target = join(root, `${spec.id}.json`);
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(spec, null, 2), "utf8");
    await fs.rename(tmp, target);

    await reloadPackages();
    const status = await (await getPackageManager()).ensure(spec.id);
    return { id: spec.id, status };
}

// 类型再导出，方便 MCP 侧只 import 一个入口。
export type { PackageManager } from "./manager/manager.js";
export { PACKAGE_MANAGER_IDS } from "./types.js";
export type {
    PackageExecOptions,
    PackageExecResult,
    PackageInstallProgress,
    PackageProgressReporter,
    PackageSpec,
    PackageStatus
} from "./types.js";


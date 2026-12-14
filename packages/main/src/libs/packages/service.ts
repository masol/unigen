// packages/main/src/libs/packages/service.ts
//
// PackageService 的实现。实例由启动编排创建并注入到 appLife.packages；
// 其它模块只依赖 appLife.packages，不再依赖模块级单例/函数。

import { codeRuntimePackagesRoot } from "$libs/utils/sys/dir.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type {
    PackageActiveInstallRow,
    PackageInstallResult,
    PackageService,
    PackageSnapshotRow,
    PackageStatusRow,
} from "./api.js";
import { PackageManager } from "./manager/manager.js";
import { assertPackageSpec, loadPackageSpecs } from "./spec.js";
import { PackageStateStore } from "./store.js";
import type {
    PackageExecOptions,
    PackageExecResult,
    PackageSpec,
    PackageStatus,
} from "./types.js";

function specRoot(): string {
    // spec 与 `stableConfig` 无关；统一放 `<userData>/packages/`。
    // 与"运行时"目录区分：这是"用户可编辑的 JSON"，不是"应用素材"。
    return join(process.env.UNIGEN_PACKAGES_DIR ?? "", "packages");
}

function stateFile(): string {
    // `<userData>/runtime/code/packages/_state.json`。
    //
    // 不要再用非法 id 作"路径占位符"：`codeRuntimePackageRoot` 会走
    // `sanitizePkgId` 校验，传 `_` 只会在启动时反复打出非法 id 日志。
    // 这里 `_state.json` 是**文件**，不经过 id 校验，直接用包集合根目录拼接。
    return codeRuntimePackagesRoot("_state.json");
}

/**
 * 包管理服务的生命周期宿主。
 *
 * 与旧的模块级 `PackageHost` 单例不同：本类不再导出单例、便捷函数或
 * 全局 `packageManager`；实例由启动编排创建后注入到 `appLife.packages`。
 */
export class PackageManagerService implements PackageService {
    readonly #state: PackageStateStore;
    readonly #manager: PackageManager;
    #initPromise: Promise<void> | null = null;
    #hooksRegistered = false;

    constructor() {
        this.#state = new PackageStateStore(stateFile());
        this.#manager = new PackageManager(new Map(), this.#state);
        this.#registerHooks();
    }

    #registerHooks(): void {
        if (this.#hooksRegistered) return;
        this.#hooksRegistered = true;
        appLife.beforeQuit.tapPromise("PackageManagerService", async () => {
            await this.#state.flush();
        });
    }

    async init(): Promise<void> {
        if (!this.#initPromise) {
            this.#initPromise = this.#doInit();
        }
        await this.#initPromise;
    }

    async #doInit(): Promise<void> {
        await this.#state.load();

        try {
            const specs = await loadPackageSpecs(specRoot());
            this.#manager.replaceSpecs(specs);
            Logger.log(
                `[packages] 初始化完成：${specs.size} 个外部软件定义（root=${specRoot()}）。`,
            );
        } catch (error) {
            Logger.error(
                `[packages] 加载包定义失败（按空清单处理）：${error instanceof Error ? error.message : String(error)}`,
            );
            this.#manager.replaceSpecs(new Map());
        }
    }

    async reload(): Promise<void> {
        await this.init();
        const specs = await loadPackageSpecs(specRoot());
        this.#manager.replaceSpecs(specs);
    }

    async dispose(): Promise<void> {
        await this.#state.flush();
        this.#initPromise = null;
    }

    async ensure(id: string, signal?: AbortSignal): Promise<PackageStatus> {
        await this.init();
        return this.#manager.ensure(id, signal);
    }

    async resolve(id: string): Promise<PackageStatus> {
        await this.init();
        return this.#manager.resolve(id);
    }

    async exec(
        id: string,
        options: PackageExecOptions = {},
    ): Promise<PackageExecResult> {
        await this.init();
        return this.#manager.exec(id, options);
    }

    async uninstall(id: string): Promise<{ removed: boolean }> {
        await this.init();
        return this.#manager.uninstall(id);
    }

    async ensureWithSpec(
        spec: PackageSpec,
        signal?: AbortSignal,
    ): Promise<PackageStatus> {
        await this.init();
        return this.#manager.ensureWithSpec(spec, signal);
    }

    async resolveWithSpec(spec: PackageSpec): Promise<PackageStatus> {
        await this.init();
        return this.#manager.resolveWithSpec(spec);
    }

    async uninstallWithSpec(
        spec: PackageSpec,
    ): Promise<{ removed: boolean }> {
        await this.init();
        return this.#manager.uninstallWithSpec(spec);
    }

    async listStatus(
        options: { installedOnly?: boolean; force?: boolean } = {},
    ): Promise<PackageStatusRow[]> {
        await this.init();
        return this.#manager.listStatus(options);
    }

    async listActiveInstalls(): Promise<PackageActiveInstallRow[]> {
        await this.init();
        return this.#manager.listActiveInstalls();
    }

    async snapshot(): Promise<PackageSnapshotRow[]> {
        await this.init();
        return this.#manager.snapshot();
    }

    async listSpecs(): Promise<PackageSpec[]> {
        await this.init();
        return this.#manager.listSpecs();
    }

    async getSpec(id: string): Promise<PackageSpec | undefined> {
        await this.init();
        return this.#manager.getSpec(id);
    }

    async installFromJson(json: string): Promise<PackageInstallResult> {
        let parsed: unknown;
        try {
            parsed = JSON.parse(json) as unknown;
        } catch (error) {
            throw new Error(
                `包定义 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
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

        await this.reload();
        const status = await this.#manager.ensure(spec.id);
        return { id: spec.id, status };
    }
}
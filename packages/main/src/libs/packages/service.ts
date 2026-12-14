// packages/main/src/libs/packages/service.ts
//
// PackageService 的实现。实例由启动编排创建并注入到 appLife.packages；
// 其它模块只依赖 appLife.packages，不再依赖模块级单例/函数。
//
// 新机制下：
//   - 不再读取外部 `<userData>/packages/*.json`；
//   - 不再提供内建 spec；
//   - `ensureWithSpec(spec)` 成功后完整 spec 写入 `_state.json`；
//   - 启动时加载 state，并用 `impl.isInstalled(spec)` 清理失效记录。

import { codeRuntimePackagesRoot } from "$libs/utils/sys/dir.js";
import { appLife } from "$libs/utils/tapable/applife.js";
import Logger from "electron-log/main.js";
import type {
    PackageActiveInstallRow,
    PackageService,
    PackageSnapshotRow,
    PackageStatusRow,
} from "./api.js";
import { PACKAGE_IMPLS } from "./manager/impl.js";
import { PackageManager } from "./manager/manager.js";
import { PackageStateStore } from "./store.js";
import type {
    PackageExecOptions,
    PackageExecResult,
    PackageSpec,
    PackageStatus,
} from "./types.js";

function stateFile(): string {
    // `<userData>/runtime/code/packages/_state.json`。
    //
    // `_state.json` 是**文件**，不经过 id 校验，直接用包集合根目录拼接。
    // 文件内容为 `Record<id, PackageStateRecord>`，其中 PackageStateRecord
    // 携带完整 PackageSpec。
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
        this.#manager = new PackageManager(this.#state);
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
        await this.#reconcileInstalledSpecs();
        Logger.log(
            `[packages] 初始化完成：${this.#state.listSpecs().length
            } 个已持久化软件记录（state=${stateFile()}）。`,
        );
    }

    /**
     * 启动扫描：以 `_state.json` 为候选，检查每个 spec 的安装入口是否仍存在。
     *
     * 为什么用 `impl.isInstalled(spec)` 而不是 `impl.probe(spec)`：
     *   - probe 依赖 runtime 管理器二进制；启动早期 runtime 未就绪时
     *     probe 会返回 null，若据此删除会误删真实安装记录；
     *   - `isInstalled` 只检查确定性的安装产物路径（npm prefix 下的
     *     bin、uv 的 `python/bin/<exe>`），不授权、不启动子进程；
     *   - 检查失败时**保守保留**，避免临时 IO 问题导致记录丢失。
     */
    async #reconcileInstalledSpecs(): Promise<void> {
        const specs = this.#state.listSpecs();
        if (specs.length === 0) {
            Logger.log("[packages] 启动扫描：没有已持久化的软件记录。");
            return;
        }

        let removed = 0;
        let kept = 0;

        await Promise.all(
            specs.map(async (spec) => {
                const impl = PACKAGE_IMPLS[spec.manager];
                if (!impl) {
                    this.#state.delete(spec.id);
                    removed += 1;
                    Logger.warn(
                        `[packages] 移除未知管理器记录：${spec.id} (${spec.manager})`,
                    );
                    return;
                }

                try {
                    const present = await impl.isInstalled(spec);
                    if (!present) {
                        this.#state.delete(spec.id);
                        removed += 1;
                        Logger.log(
                            `[packages] 移除失效安装记录：${spec.id}（入口 ${spec.executable} 不存在）`,
                        );
                    } else {
                        kept += 1;
                    }
                } catch (error) {
                    // 检查失败时保守保留，避免因临时 IO / runtime 未就绪误删记录。
                    kept += 1;
                    Logger.warn(
                        `[packages] 校验安装记录 ${spec.id} 失败，保守保留：${error instanceof Error
                            ? error.message
                            : String(error)
                        }`,
                    );
                }
            }),
        );

        if (removed > 0) {
            await this.#state.flush();
        }
        Logger.log(
            `[packages] 启动扫描完成：保留 ${kept} 个，移除 ${removed} 个。`,
        );
    }

    /**
     * 重新从持久化状态加载，并清理失效安装记录。
     *
     * 外部 spec 热更已废弃；本方法保留用于 UI「刷新」或测试。
     */
    async reload(): Promise<void> {
        await this.#state.flush();
        this.#initPromise = null;
        await this.init();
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
}
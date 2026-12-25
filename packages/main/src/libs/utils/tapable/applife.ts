// packages/main/src/libs/utils/tapable/applife.ts
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { ChannelManagerService } from '$libs/channels/api.js';
import type { CodeRuntimeService } from '$libs/coderuntime/types.js';
import type { CronerService } from '$libs/croner/api.js';
import type { McpRouteService } from '$libs/mcp/api.js';
import type { PackageService } from '$libs/packages/api.js';
import type { SwiplService } from '$libs/prolog/api.js';
import type { EmbedSwitchPayload } from '$libs/searchsrv/embedding/embedding-manager.ts';
import type { ToolDBService } from '$libs/tooldb/type.js';
import type { App } from 'electron';
import Logger from 'electron-log/main.js';
import pTimeout from 'p-timeout';
import { TrackableDeferred } from '../promise.js';
import { AsyncParallelHook } from './hookable.js';

/**
 * 应用级生命周期管理。
 *
 * 提供两套 hook 接口：
 * - `beforeQuit` / `onEmbedSwitch`：AsyncParallelHook 风格（tap/tapPromise 兼容 tapable，
 *   注册方可使用返回的 unregister 函数做动态注销）。
 * - `hooks`：原生 Hookable 实例（**当前无内部使用**，保留以兼容潜在的高级调用方；
 *   若 grep 确认无引用可直接删除）。
 *
 * 此外承载「应用级依赖注入注册位」：
 * - `coderuntime`：代码运行时服务的注册表。真实实现在启动编排阶段由
 *   外部赋值（例如 `appLife.coderuntime = codeRuntimeManager`），
 *   `tooldb/tools/proc` 通过 `appLife.coderuntime` 访问能力，不再直接
 *   import `coderuntime/manager` —— 从而打断
 *   `tools/proc → coderuntime/manager → tooldb/... → tools/proc` 的
 *   循环依赖。
 * - `mcpRoute`：MCP 路由门的注册表。与 `coderuntime` 同构；调用方通过
 *   `appLife.setMcpRoute(service)` / `appLife.mcpRoute` 访问能力，
 *   **不再需要 import `$libs/mcp/route.js`** —— 从而打断
 *   `tooldb/tools → mcp/route → connection/prerequisite-pool → ... → tooldb/tools`
 *   的循环依赖。能力契约见 `$libs/mcp/api.ts` 的 `McpRouteService`。
 * - `globalToolDB`：全局工具库服务的注册表。与 `coderuntime` / `mcpRoute` 同构；
 *   调用方通过 `appLife.setGlobalToolDB(service)` / `appLife.globalToolDB`
 *   访问能力，避免直接 import `tooldb/globaltooldb.js` 单例。
 * - `packages`：二级软件包服务的注册表。调用方通过
 *   `appLife.setPackages(service)` / `appLife.packages` 访问能力，
 *   避免直接 import `$libs/packages` 的实现或单例。
 * - `channels`：通信通道管理器。调用方通过
 *   `appLife.setChannels(service)` / `appLife.channels` 访问能力，
 *   避免直接 import `$libs/channels/manager` 的实现；
 *   从而打断 `UnigenModule → channels/manager → store → ... → UnigenModule`
 *   这类可能出现的循环依赖。
 * - `croner`：croner 后台调度服务。结构与 `channels` 同构；对外契约见
 *   `$libs/croner/api.ts` 的 `CronerService`（纯类型，运行时零依赖）。
 * - `swipl`：SWI-Prolog 服务。对外契约见 `$libs/prolog/api.ts` 的
 *   `SwiplService`（纯类型，运行时零依赖）。实际 prolog 运行时**只**存在于
 *   worker；主进程侧只是代理，避免 6.2MB wasm-bundle 阻塞主进程 event loop。
 */
class AppLife {
    /**
     * 退出前清理钩子：所有回调并行执行，全部完成才算结束。
     * 注册方使用 `appLife.beforeQuit.tapPromise('name', fn)`，
     * 或 `tap(...)` 注册同步清理；通过返回的 unregister / `untap('name')` 注销。
     */
    public beforeQuit = new AsyncParallelHook();
    public onEmbedSwitch = new AsyncParallelHook<[EmbedSwitchPayload]>();

    /**
     * 原生 Hookable 实例，供需要细粒度控制的场景使用。
     */
    // public hooks: Hookable<Record<string, HookCallback>> = new Hookable<Record<string, HookCallback>>();

    public bootstrapped: TrackableDeferred<void> = new TrackableDeferred<void>();

    private isInitialized = false;
    private isCleanedUp = false;
    /** 与 isCleanedUp 分离：避免清理进行中再次触发 before-quit 导致 hook 重复执行 */
    private isCleaningUp = false;

    /**
     * 运行时服务注册位（依赖注入）。
     *
     * 目的：打断 `tooldb/tools/proc → coderuntime/manager → tooldb/...`
     * 的循环依赖。`coderuntime` 的真实实现在应用启动编排中由外部赋值；
     * `tools/proc` 只通过 `appLife.coderuntime` 访问能力，不再直接
     * import `coderuntime/manager`。
     *
     * TODO(架构演进)：后续把这里替换成独立的注册中心 / DI 容器，
     * 并移除 `coderuntime` 这类全局单例 —— 所有依赖统一从注册表读取。
     */
    private _coderuntime: CodeRuntimeService | null = null;

    /**
     * 读取运行时服务。未注入时抛错，避免调用方静默拿到 `undefined`。
     *
     * 语义：
     * - 由启动编排在 `app.whenReady()` 之后注入；
     * - 工具调用发生在注入之后，若确实未注入，应视为启动编排错误，
     *   立即暴露而不是静默降级。
     */
    public get coderuntime(): CodeRuntimeService {
        const service = this._coderuntime;
        if (!service) {
            throw new Error(
                '[AppLife] coderuntime 尚未注入；应在启动编排中为 ' +
                '`appLife.coderuntime` 赋一个 `CodeRuntimeService` 实现。',
            );
        }
        return service;
    }

    /**
     * 注入运行时服务。由应用启动编排调用。
     *
     * 不提供清空方法：进程生命周期内应始终有可用的运行时服务；
     * 若测试需要重置，直接操作 `_coderuntime` 即可（测试专用）。
     */
    public setCoderuntime(service: CodeRuntimeService) {
        this._coderuntime = service;
    }

    /**
     * MCP 路由服务注册位（依赖注入）。
     *
     * 目的：打断 `tooldb/tools → mcp/route → connection/prerequisite-pool
     * → notify → ... → tooldb/tools` 的循环依赖。真实实现由启动编排
     * 注入（通常就是 `$libs/mcp/route.ts` 导出的 `mcpRoute` 单例）。
     *
     * 对外契约：`McpRouteService`（见 `$libs/mcp/api.ts`）。该接口是
     * **纯类型**，运行时零依赖，因此在本文件里对它做 `import type`
     * 不会引入新的循环边。
     */
    private _mcpRoute: McpRouteService | null = null;

    /**
     * 读取 MCP 路由服务。
     *
     * 未注入时抛错，与 `coderuntime` 的行为对齐：宁可让调用方立即暴露
     * 装配缺失，也不返回 `undefined` 造成下游无意义的运行时错误。
     */
    public get mcpRoute(): McpRouteService {
        const service = this._mcpRoute;
        if (!service) {
            throw new Error(
                '[AppLife] mcpRoute 尚未注入；应在启动编排中调用 ' +
                '`appLife.setMcpRoute(...)` 传入一个 `McpRouteService` 实现。',
            );
        }
        return service;
    }

    /**
     * 注入 MCP 路由服务。由应用启动编排调用。
     *
     * 不提供清空方法：进程生命周期内应始终有可用的 mcp 路由；
     * 若测试需要重置，直接操作 `_mcpRoute` 即可（测试专用）。
     */
    public setMcpRoute(service: McpRouteService) {
        this._mcpRoute = service;
    }

    /**
     * 全局工具库服务注册位（依赖注入）。
     *
     * 对外契约：`ToolDBService`（见 `$libs/tooldb/type.ts`）。该接口是
     * **纯类型**，运行时零依赖，因此在本文件里对它做 `import type`
     * 不会引入新的循环边。
     */
    private _globalToolDB: ToolDBService | null = null;

    /**
     * 读取全局工具库服务。
     *
     * 未注入时抛错，与 `coderuntime` / `mcpRoute` 的行为对齐。
     */
    public get globalToolDB(): ToolDBService {
        const service = this._globalToolDB;
        if (!service) {
            throw new Error(
                '[AppLife] globalToolDB 尚未注入；应在启动编排中调用 ' +
                '`appLife.setGlobalToolDB(...)` 传入一个 `ToolDBService` 实现。',
            );
        }
        return service;
    }

    /**
     * 注入全局工具库服务。由应用启动编排调用。
     *
     * 不提供清空方法：进程生命周期内应始终有可用的工具库服务；
     * 若测试需要重置，直接操作 `_globalToolDB` 即可（测试专用）。
     */
    public setGlobalToolDB(service: ToolDBService) {
        this._globalToolDB = service;
    }

    /**
     * 二级软件包服务注册位（依赖注入）。
     *
     * 对外契约：`PackageService`（见 `$libs/packages/api.ts`）。该接口是
     * **纯类型**，运行时零依赖，因此在本文件里对它做 `import type`
     * 不会引入新的循环边。
     */
    private _packages: PackageService | null = null;

    /**
     * 读取二级软件包服务。
     *
     * 未注入时抛错，与 `coderuntime` / `mcpRoute` / `globalToolDB`
     * 的行为对齐。
     */
    public get packages(): PackageService {
        const service = this._packages;
        if (!service) {
            throw new Error(
                '[AppLife] packages 尚未注入；应在启动编排中调用 ' +
                '`appLife.setPackages(...)` 传入一个 `PackageService` 实现。',
            );
        }
        return service;
    }

    /**
     * 注入二级软件包服务。由应用启动编排调用。
     *
     * 不提供清空方法：进程生命周期内应始终有可用的包管理服务；
     * 若测试需要重置，直接操作 `_packages` 即可（测试专用）。
     */
    public setPackages(service: PackageService) {
        this._packages = service;
    }

    /**
     * 通信通道管理器注册位（依赖注入）。
     *
     * 对外契约：`ChannelManagerService`（见 `$libs/channels/api.ts`）。
     * 该接口是**纯类型**，运行时零依赖，因此在本文件里对它做 `import type`
     * 不会引入新的循环边。
     */
    private _channels: ChannelManagerService | null = null;

    /**
     * 读取通道管理器。
     *
     * 未注入时抛错，与其它服务的行为对齐。
     */
    public get channels(): ChannelManagerService {
        const service = this._channels;
        if (!service) {
            throw new Error(
                '[AppLife] channels 尚未注入；应在启动编排中调用 ' +
                '`appLife.setChannels(...)` 传入一个 `ChannelManagerService` 实现。',
            );
        }
        return service;
    }

    /**
     * 注入通道管理器。由应用启动编排调用。
     *
     * 不提供清空方法：进程生命周期内应始终有可用的通道管理器；
     * 若测试需要重置，直接操作 `_channels` 即可（测试专用）。
     */
    public setChannels(service: ChannelManagerService) {
        this._channels = service;
    }

    /**
     * Croner 服务注册位（依赖注入）。
     *
     * 对外契约：`CronerService`（见 `$libs/croner/api.ts`）。
     * 该接口是**纯类型**，运行时零依赖，因此在本文件里对它做 `import type`
     * 不会引入新的循环边。
     *
     * 注：`init()` 不在 `CronerService` 接口上 —— 它属于启动编排的
     * 内部细节，由 `UnigenModule` 直接持有 `CronerManager` 实例调用。
     * 运行时使用方只通过本 getter 拿 `CronerService`（`start` / `stop` / CRUD）。
     */
    private _croner: CronerService | null = null;

    /**
     * 读取 croner 服务。
     *
     * 未注入时抛错，与其它服务的行为对齐。
     */
    public get croner(): CronerService {
        const service = this._croner;
        if (!service) {
            throw new Error(
                '[AppLife] croner 尚未注入；应在启动编排中调用 ' +
                '`appLife.setCroner(...)` 传入一个 `CronerService` 实现。',
            );
        }
        return service;
    }

    /**
     * 注入 croner 服务。由应用启动编排调用。
     *
     * 不提供清空方法：进程生命周期内应始终有可用的 croner 服务；
     * 若测试需要重置，直接操作 `_croner` 即可（测试专用）。
     */
    public setCroner(service: CronerService) {
        this._croner = service;
    }

    /**
     * SWI-Prolog 服务注册位（依赖注入）。
     *
     * 对外契约：`SwiplService`（见 `$libs/prolog/api.ts`）。
     * 该接口是**纯类型**，运行时零依赖，因此在本文件里对它做 `import type`
     * 不会引入新的循环边。
     *
     * 真实实现由启动编排注入，通常是 `new SwiplManager()`（$libs/prolog/manager.ts）。
     * **生命周期契约**：`SwiplManager.shutdown()` 是异步的，且必须在进程退出前
     * 完成。推荐在启动编排中按如下方式注册：
     *
     * ```ts
     * import { SwiplManager } from '$libs/prolog/manager.js';
     * const swipl = new SwiplManager();
     * appLife.setSwipl(swipl);
     * appLife.beforeQuit.tapPromise('swipl', () => swipl.shutdown());
     * ```
     *
     * 这段注册**不由** `AppLife.init()` 代劳：一方面 `AppLife` 保持与业务
     * 依赖解耦（不做为第三方服务自动注册 before-quit 钩子），另一方面
     * `SwiplManager` 的构造/注入时机在不同启动编排中不完全一致。
     */
    private _swipl: SwiplService | null = null;

    /**
     * 读取 SWI-Prolog 服务。
     *
     * 未注入时抛错，与其它服务的行为对齐。
     */
    public get swipl(): SwiplService {
        const service = this._swipl;
        if (!service) {
            throw new Error(
                '[AppLife] swipl 尚未注入；应在启动编排中调用 ' +
                '`appLife.setSwipl(...)` 传入一个 `SwiplService` 实现。',
            );
        }
        return service;
    }

    /**
     * 注入 SWI-Prolog 服务。由应用启动编排调用。
     *
     * 不提供清空方法：进程生命周期内应始终有可用的 SWI-Prolog 服务；
     * 若测试需要重置，直接操作 `_swipl` 即可（测试专用）。
     */
    public setSwipl(service: SwiplService) {
        this._swipl = service;
    }

    public init(app: App, timeoutMs: number = 30000): void {
        if (this.isInitialized) return;
        this.isInitialized = true;

        app.on('before-quit', async (e) => {
            if (this.isCleanedUp) return;

            if (this.isCleaningUp) {
                // 清理正在进行中：直接阻止二次进入，但保留退出阻断，直到清理完成或超时。
                e.preventDefault();
                return;
            }

            this.isCleaningUp = true;
            e.preventDefault();

            try {
                const startTs = Date.now();
                await pTimeout(
                    this.beforeQuit.promise(),
                    { milliseconds: timeoutMs, message: '退出清理超时' }
                );
                Logger.info(`[AppLife] 所有退出清理任务已完成。耗时: ${Date.now() - startTs}ms`);
            } catch (err: any) {
                if (err?.name === 'TimeoutError') {
                    Logger.error(`[AppLife] 退出清理超时 (${timeoutMs}ms)`);
                } else {
                    Logger.error(`[AppLife] 退出清理钩子执行出错:`, err);
                }
            } finally {
                this.isCleanedUp = true;
                this.isCleaningUp = false;
                app.quit();
            }
        });
    }
}

const KEY = Symbol.for('unigen.singleton.applife');

export const appLife: AppLife = ((globalThis as any)[KEY] ??= new AppLife());
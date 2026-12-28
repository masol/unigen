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
import type { Z3Service } from '$libs/z3/api.js';
import type { App } from 'electron';
import Logger from 'electron-log/main.js';
import pTimeout from 'p-timeout';
import { TrackableDeferred } from '../promise.js';
import { AsyncParallelHook } from './hookable.js';

/**
 * 应用级生命周期管理。
 *
 * 提供两套 hook 接口：
 * - `beforeQuit` / `onEmbedSwitch`：AsyncParallelHook 风格。
 * - `hooks`：原生 Hookable 实例（当前无内部使用，保留兼容）。
 *
 * 此外承载「应用级依赖注入注册位」：coderuntime / mcpRoute / globalToolDB /
 * packages / channels / croner / swipl / z3。各注册位均通过纯类型接口
 * 解耦，避免循环依赖。
 */
class AppLife {
    public beforeQuit = new AsyncParallelHook();
    public onEmbedSwitch = new AsyncParallelHook<[EmbedSwitchPayload]>();

    public bootstrapped: TrackableDeferred<void> = new TrackableDeferred<void>();

    private isInitialized = false;
    private isCleanedUp = false;
    private isCleaningUp = false;

    private _coderuntime: CodeRuntimeService | null = null;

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

    public setCoderuntime(service: CodeRuntimeService) {
        this._coderuntime = service;
    }

    private _mcpRoute: McpRouteService | null = null;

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

    public setMcpRoute(service: McpRouteService) {
        this._mcpRoute = service;
    }

    private _globalToolDB: ToolDBService | null = null;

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

    public setGlobalToolDB(service: ToolDBService) {
        this._globalToolDB = service;
    }

    private _packages: PackageService | null = null;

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

    public setPackages(service: PackageService) {
        this._packages = service;
    }

    private _channels: ChannelManagerService | null = null;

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

    public setChannels(service: ChannelManagerService) {
        this._channels = service;
    }

    private _croner: CronerService | null = null;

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

    public setCroner(service: CronerService) {
        this._croner = service;
    }

    /**
     * SWI-Prolog 服务注册位（依赖注入）。
     *
     * 对外契约：`SwiplService`（见 `$libs/prolog/api.ts`）。
     * 真实实现由启动编排注入，通常是 `new SwiplManager()`。
     * 生命周期：`SwiplManager.shutdown()` 是异步的，须在进程退出前完成。
     */
    private _swipl: SwiplService | null = null;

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

    public setSwipl(service: SwiplService) {
        this._swipl = service;
    }

    /**
     * Z3 SMT 服务注册位（依赖注入）。
     *
     * 对外契约：`Z3Service`（见 `$libs/z3/api.ts`）。
     * 真实实现由启动编排注入，通常是 `new Z3Manager()`。
     * 职责：读取 LLM 维护的 .smt2 文件并运行 z3，返回 sat/unsat/unknown/error。
     */
    private _z3: Z3Service | null = null;

    public get z3(): Z3Service {
        const service = this._z3;
        if (!service) {
            throw new Error(
                '[AppLife] z3 尚未注入；应在启动编排中调用 ' +
                '`appLife.setZ3(...)` 传入一个 `Z3Service` 实现。',
            );
        }
        return service;
    }

    public setZ3(service: Z3Service) {
        this._z3 = service;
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
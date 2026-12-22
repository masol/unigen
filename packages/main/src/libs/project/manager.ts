import { configService } from '$libs/store/index.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import { delay } from '$libs/utils/promise.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import { crpc_openproject, crpc_ping } from '$libs/utils/ui/crpc-shortcuts.js';
import { WindowService } from '$libs/utils/window.js';
import Logger from 'electron-log/main.js';
import pMap from 'p-map';
import { getErrorMessage } from 'radashi';
import { ProjectContainer } from './project.js';

const CLIENT_READY_POLL_INTERVAL_MS = 500;
const CLIENT_READY_TIMEOUT_MS = 2 * 60 * 1000;
const CLIENT_PING_TIMEOUT_MS = 1000;
const OPEN_PROJECT_TIMEOUT_MS = 5 * 60 * 1000;

class ProjectManager {
    private prjId = 0;
    private projects: ProjectContainer[] = [];
    private readonly pendingByPath = new Map<string, Promise<ProjectContainer>>();

    private newProject(wid: number): ProjectContainer {
        const prj = new ProjectContainer(wid, ++this.prjId);
        this.projects.push(prj);
        return prj;
    }

    private removeProject(prj: ProjectContainer): void {
        const index = this.projects.indexOf(prj);
        if (index !== -1) {
            this.projects.splice(index, 1);
        }
    }

    constructor() {
        appLife.beforeQuit.tapPromise('ProjectManager', async () => {
            Logger.debug('[ProjectManager] 正在清理资源...');
            await pMap(
                this.projects,
                (prj) => prj.close(),
                { concurrency: configService().get("concurrency") }
            )
            console.log('[ProjectManager] 清理资源完成。');
        });

        appLife.onEmbedSwitch.tapPromise("ProjectManager", async () => {
            await pMap(this.projects, async (prj) => {
                void (prj);
                // @todo: 这里调用prj的lance来刷新。
                // return await prj.lanc
            }, {
                concurrency: configService().get("concurrency")
            })
            Logger.debug("[ProjectManager] 处理嵌入模型切换事件。")
        })
    }

    getByPath(path: string): ProjectContainer | undefined {
        return this.projects.find(prj => prj.path === path);
    }

    getById(id: number): ProjectContainer | undefined {
        return this.projects.find(prj => prj.prjId === id);
    }

    getByWindow(wid: number): ProjectContainer | undefined {
        return this.projects.find(prj => prj.wid === wid);
    }

    ensureProject(wid: number): ProjectContainer {
        let prj = this.getByWindow(wid);
        if (!prj) {
            prj = this.newProject(wid);
        }
        return prj
    }

    /**
     * 根据项目目录路径确保一个 `ProjectContainer` 存在。
     *
     *   1) 查找是否已有某个 ProjectContainer 的 path 等于入参；
     *   2) 若存在 → 直接返回；
     *   3) 若不存在 → 创建窗口和 ProjectContainer，等待客户端就绪后
     *      调用 openproject，最后显示窗口并返回。
     *
     * 同一 path 的并发调用会复用同一个 pending Promise，避免重复创建窗口。
     */
    async ensureProjectByPath(path: string): Promise<ProjectContainer> {
        const existing = this.getByPath(path);
        if (existing) {
            return existing;
        }

        const pending = this.pendingByPath.get(path);
        if (pending) {
            return pending;
        }

        const task = this.createAndOpenProject(path);
        this.pendingByPath.set(path, task);

        try {
            return await task;
        } finally {
            if (this.pendingByPath.get(path) === task) {
                this.pendingByPath.delete(path);
            }
        }
    }

    private async createAndOpenProject(path: string): Promise<ProjectContainer> {
        const win = await WindowService.instance.createWindow();
        if (!win) {
            throwUnprocessable(`为项目${path}新建窗口失败。`);
        }

        const prj = this.newProject(win.id);
        try {
            await this.waitForClientReady(prj);
            await crpc_openproject(prj, path, OPEN_PROJECT_TIMEOUT_MS);
            WindowService.instance.showWindow(win);
            return prj;
        } catch (error) {
            this.removeProject(prj);
            await this.cleanupFailedProject(prj, win, path);
            throw error;
        }
    }

    private async waitForClientReady(prj: ProjectContainer): Promise<void> {
        const deadline = Date.now() + CLIENT_READY_TIMEOUT_MS;
        let lastError: unknown;

        while (Date.now() < deadline) {
            const remaining = deadline - Date.now();
            try {
                const { ready } = await crpc_ping(
                    prj,
                    Math.min(CLIENT_PING_TIMEOUT_MS, remaining),
                );
                if (ready) {
                    return;
                }
            } catch (error) {
                lastError = error;
            }

            const sleepMs = Math.min(
                CLIENT_READY_POLL_INTERVAL_MS,
                deadline - Date.now(),
            );
            if (sleepMs > 0) {
                await delay(sleepMs);
            }
        }

        throw new Error(
            `等待项目客户端就绪超时（${CLIENT_READY_TIMEOUT_MS}ms）` +
            (lastError === undefined ? '' : `：${getErrorMessage(lastError)}`),
            lastError === undefined ? undefined : { cause: lastError },
        );
    }

    private async cleanupFailedProject(
        prj: ProjectContainer,
        win: unknown,
        path: string,
    ): Promise<void> {
        try {
            await prj.close();
        } catch (error) {
            Logger.warn(
                `[ProjectManager] 清理失败项目资源失败 path=${path}: ${getErrorMessage(error)}`,
            );
        }

        const closable = win as {
            close?: () => void;
            isDestroyed?: () => boolean;
        };
        const destroyed =
            typeof closable.isDestroyed === 'function'
                ? closable.isDestroyed()
                : false;

        if (!destroyed && typeof closable.close === 'function') {
            try {
                closable.close();
            } catch (error) {
                Logger.warn(
                    `[ProjectManager] 关闭失败项目窗口失败 path=${path}: ${getErrorMessage(error)}`,
                );
            }
        }
    }
}

const KEY = Symbol.for('unigen.singleton.projectManager');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const projectManager: ProjectManager = ((globalThis as any)[KEY] ??= new ProjectManager());
import { configService } from '$libs/store/index.js';
import { appLife } from '$libs/utils/tapable/applife.js';
import Logger from 'electron-log/main.js';
import pMap from 'p-map';
import { ProjectContainer } from './project.js';


class ProjectManager {
    private prjId = 0;
    private projects: ProjectContainer[] = [];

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
            prj = new ProjectContainer(wid, ++this.prjId);
            this.projects.push(prj);
        }
        return prj
    }

    /**
     * 根据项目目录路径确保一个 `ProjectContainer` 存在。
     *
     * @todo 尚未实现（占位）。用户随后补全完整逻辑。完整意图可能是：
     *   1) 查找是否已有某个 ProjectContainer 的 path 等于入参；
     *   2) 若存在 → 返回之；
     *   3) 若不存在 → 创建新的 ProjectContainer（需要指定 wid），
     *      并调用其 `open(path)` 完成打开。
     *
     * 当前占位实现：
     *   - 仅做查找；找到即返回；
     *   - 未找到时打一条 warn 日志并返回 `undefined`（不抛错），
     *     以便上层调用方可以容错继续（例如不阻塞配置写入）。
     *
     * 返回 `Promise`（异步签名）：给未来实现「创建 + open（异步）」留空间；
     * 当前实现内部不 await，直接返回结果，同样符合签名约定。
     */
    async ensureProjectByPath(
        path: string,
    ): Promise<ProjectContainer | undefined> {
        const existing = this.getByPath(path);
        if (!existing) {
            Logger.warn(
                `[ProjectManager] ensureProjectByPath 占位实现：` +
                `未找到已有项目 path=${path}`,
            );
        }
        return existing;
    }
}

const KEY = Symbol.for('unigen.singleton.projectManager');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const projectManager: ProjectManager = ((globalThis as any)[KEY] ??= new ProjectManager());
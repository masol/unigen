import { CmdsDirName } from '$libs/const.js';
import { configService } from '$libs/store/index.js';
import { throwUnprocessable } from '$libs/utils/err.js';
import { dataCenter } from '$libs/utils/sys/data.js';
import {
    chatCommandBaseSchema,
    type ChatCommand,
} from '$types/shared/api/cmds.js';
import Logger from 'electron-log/main.js';
import fg from 'fast-glob';
import { pathExists } from 'fs-extra';
import { readFile } from 'fs/promises';
import pMap from 'p-map';
import { join } from 'path';

/** 每个命令目录必须包含的元信息文件名。 */
const CMD_META_FILE = 'cmd.json';
/** 每个命令目录必须包含的指令入口（相对目录）。 */
const CMD_INDEX_PATH = join('pac', 'index.md');

export interface CmdOptions {
    /**
     * 命令根目录列表。顺序即优先级：数组越靠前的目录优先级越低，
     * 靠后的目录会覆盖前面目录中相同 id 的命令。
     * 该约定与 kc.ts / dataCenter 的读取顺序一致。
     */
    roots: string[];
    /** 是否全局命令池；写入 ChatCommand.isGlobal。 */
    isGlobal: boolean;
}

/**
 * 命令子系统。
 *
 * 有效命令（命令目录）必须同时具备：
 *   - cmd.json：定义 ChatCommand 基类字段（id/label/desc）；
 *   - pac/index.md：命令实际的执行指令入口（预留）。
 *
 * 同名 id 时：后扫描目录覆盖先扫描目录，配合 roots 顺序实现
 * "userData ≻ resource" 与 "项目 ≻ 全局" 的覆盖语义。
 */
export class Cmd {
    readonly #roots: string[];
    readonly #isGlobal: boolean;
    #commands: ChatCommand[] | null = null;

    constructor(options: CmdOptions) {
        this.#roots = options.roots;
        this.#isGlobal = options.isGlobal;
    }

    get isGlobal(): boolean {
        return this.#isGlobal;
    }

    /** 当前已加载的命令快照；未加载时为 null。 */
    get cached(): ChatCommand[] | null {
        return this.#commands;
    }

    /**
     * 获取命令列表；首次调用扫描磁盘，其后返回缓存。
     *
     * @param force 为 true 时强制重扫
     */
    async getCommands(force = false): Promise<ChatCommand[]> {
        if (!force && this.#commands) {
            return this.#commands;
        }
        this.#commands = await this.#scan();
        return this.#commands;
    }

    /** 强制重扫磁盘。 */
    async reload(): Promise<ChatCommand[]> {
        return this.getCommands(true);
    }

    /**
     * 清空缓存。
     * 供项目关闭时调用，释放上一项目的数据；只丢弃内存快照，不触碰磁盘。
     */
    clear(): void {
        this.#commands = null;
    }

    async #scan(): Promise<ChatCommand[]> {
        // id -> ChatCommand；后写入覆盖先写入
        const merged = new Map<string, ChatCommand>();

        for (const root of this.#roots) {
            if (!(await pathExists(root))) continue;

            const subDirs = await fg('*', {
                cwd: root,
                onlyDirectories: true,
                dot: false,
            });

            const loaded = await pMap(
                subDirs,
                (sub) => this.#loadOne(join(root, sub)),
                { concurrency: configService().get('concurrency') },
            );

            for (const cmd of loaded) {
                if (cmd) merged.set(cmd.id, cmd);
            }
        }

        const result = [...merged.values()];
        Logger.log(
            `[Cmd] 扫描完成: isGlobal=${this.#isGlobal} roots=${this.#roots.length} commands=${result.length}`,
        );
        return result;
    }

    async #loadOne(dir: string): Promise<ChatCommand | null> {
        const metaPath = join(dir, CMD_META_FILE);
        const indexFilePath = join(dir, CMD_INDEX_PATH);

        // 必备文件检查：缺一即视为无效命令，静默跳过（只有缺 index.md 才 warn 提示）。
        if (!(await pathExists(metaPath))) return null;
        if (!(await pathExists(indexFilePath))) {
            Logger.warn(`[Cmd] 命令 ${dir} 缺少 ${CMD_INDEX_PATH}，忽略。`);
            return null;
        }

        let raw: unknown;
        try {
            raw = JSON.parse(await readFile(metaPath, 'utf-8'));
        } catch (e) {
            Logger.warn(`[Cmd] 读取命令元信息失败: ${metaPath}`, e);
            return null;
        }

        const parsed = chatCommandBaseSchema.safeParse(raw);
        if (!parsed.success) {
            Logger.warn(
                `[Cmd] 命令元信息 ${metaPath} 格式非法，忽略:`,
                parsed.error.issues,
            );
            return null;
        }

        return {
            ...parsed.data,
            path: dir,
            isGlobal: this.#isGlobal,
        };
    }
}

/**
 * 全局命令池单例。
 *
 * 与 PrjRunner 里的项目级命令池并行存在；由 UnigenModule 在启动时初始化。
 * 采用 lazy 单例，避免顶层 ESM 的初始化顺序问题。
 */
class GlobalCmdHolder {
    #cmd: Cmd | null = null;

    /** 初始化（幂等）：未初始化则构建；幂等调用 && force 时重新扫描磁盘。 */
    async init(force = false): Promise<void> {
        if (!this.#cmd) {
            this.#cmd = new Cmd({
                roots: [
                    // 顺序即优先级：resource 低，data 高
                    dataCenter.pathInRes(CmdsDirName),
                    dataCenter.pathInData(CmdsDirName),
                ],
                isGlobal: true,
            });
        }
        await this.#cmd.getCommands(force);
    }

    /** 获取全局 Cmd 实例；未初始化时抛错。 */
    get(): Cmd {
        if (!this.#cmd) {
            throwUnprocessable('[Cmd] 全局命令子系统尚未初始化。');
        }
        return this.#cmd;
    }

    /** 是否已初始化。 */
    get ready(): boolean {
        return this.#cmd !== null;
    }
}

const KEY = Symbol.for('unigen.singleton.globalCmd');
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const globalCmd: GlobalCmdHolder = ((globalThis as any)[KEY] ??= new GlobalCmdHolder());
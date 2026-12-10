// packages/main/src/libs/cmd/loader.ts
import { configService } from '$libs/store/index.js';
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
export const CMD_META_FILE = 'cmd.json';

/**
 * 每个命令目录必须包含的指令入口（相对命令目录）的分段形式。
 *
 * 对外导出，作为单一真相源：
 *   - loader 用它检测 `pac/index.md` 是否存在；
 *   - executor.ts 在"全局命令以 pacRoot = cmd.path 编译"时，用它作为
 *     PACFunctor 的 entry。
 *
 * 以分段形式而非字符串形式给出，是因为 PACFunctor 的 entry 是 `string[]`；
 * 若让调用方手写 `['pac', 'index.md']`，一旦 CMD_INDEX_PATH 变更就可能出现
 * "loader 认为存在、executor 却找不到"的逻辑裂缝。
 */
export const CMD_INDEX_SEGMENTS = ['pac', 'index.md'] as const;

/** 每个命令目录必须包含的指令入口（相对命令目录）的字符串形式。 */
const CMD_INDEX_PATH = join(...CMD_INDEX_SEGMENTS);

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
 * 命令名规范化：去首尾空白、去前导 "/"、大小写不敏感。
 *
 * 用户既可能输入 `/translate`，也可能直接写 `translate`；
 * cmd.json 里的 id 通常是 `translate`，label 通常是 `/translate`。
 * 统一归一后再比较，避免"差一个斜杠就命不中"。
 *
 * 注意：运行时入参不保证一定是 string。这里必须做类型守卫，
 * 不能直接 `(raw ?? '').trim()`，否则 number/object 等会抛
 * `trim is not a function`。
 */
export function normalizeCmdName(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    return raw.trim().replace(/^\/+/, '').toLowerCase();
}

/**
 * 判断一个命令是否可由给定名称命中：id 或 label（均规范化后）相等。
 *
 * 注意：大小写不敏感意味着 `abc` / `ABC` 两个命令目录只会命中先扫描到的那个。
 */
export function matchCommand(cmd: ChatCommand, name: unknown): boolean {
    const target = normalizeCmdName(name);
    if (!target) return false;
    return (
        normalizeCmdName(cmd.id) === target ||
        normalizeCmdName(cmd.label) === target
    );
}

/**
 * 命令池：负责把磁盘上的命令目录扫描为 ChatCommand 快照，并提供内存缓存。
 *
 * 只做"发现与元信息"，不做任何执行语义 —— 执行见 ./executor.ts。
 *
 * 有效命令（命令目录）必须同时具备：
 *   - cmd.json：定义 ChatCommand 基类字段（id/label/desc）；
 *   - pac/index.md：命令实际的执行指令入口。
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
     * 按名称查找命令（大小写不敏感，允许带前导 "/"）。
     *
     * 仅使用已加载快照（首次调用会触发扫描），不做强制重扫。
     * 未命中返回 null。
     */
    async find(name: string): Promise<ChatCommand | null> {
        const target = normalizeCmdName(name);
        if (!target) return null;

        const list = await this.getCommands();
        return list.find((c) => matchCommand(c, target)) ?? null;
    }

    /**
     * 按命令 id 精确查找（大小写不敏感）。
     *
     * 与 {@link find} 的差别：只比较 id，不比较 label。
     * 供按 cmdId 定位目录等场景使用，避免 label 恰好相同导致误命中。
     */
    async findById(id: string): Promise<ChatCommand | null> {
        const target = normalizeCmdName(id);
        if (!target) return null;

        const list = await this.getCommands();
        return list.find((c) => normalizeCmdName(c.id) === target) ?? null;
    }

    /**
     * 清空缓存。
     * 供项目关闭时调用，释放上一项目的数据；只丢弃内存快照，不触碰磁盘。
     */
    clear(): void {
        this.#commands = null;
    }

    async #scan(): Promise<ChatCommand[]> {
        // normalized id -> ChatCommand；后写入覆盖先写入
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
                if (!cmd) continue;
                merged.set(normalizeCmdName(cmd.id), cmd);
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
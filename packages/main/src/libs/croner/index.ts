// packages/main/src/libs/croner/index.ts
import { projectManager } from '$libs/project/manager.js';
import { userDataDir } from '$libs/utils/sys/dir.js';
import { crpc_sendmessage } from '$libs/utils/ui/crpc-shortcuts.js';
import {
    cronerEntrySchema,
    type CronerCronField,
    type CronerCronPattern,
    type CronerEntry,
    type CronerEntryInput,
    type CronerSchedule,
} from '$types/shared/api/croner.js';
import { sendMessagePayloadSchema } from '$types/shared/api/crpc.js';
import { Cron } from 'croner';
import Logger from 'electron-log/main.js';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { CronerService } from './api.js';

/**
 * Croner 服务实现。
 *
 * 设计约定（与客户端契约对齐）：
 *   - 客户端**不直接**操作 cron 字符串 —— API 层的 `schedule` 是结构化类型
 *     （见 `$types/shared/api/croner.ts`）；
 *   - 落盘也是**结构化**数据（不保存 cron 字符串），因此本模块只需要
 *     「结构化 → croner 可用输入（cron string 或 Date）」的单向转换：
 *         · `cron` 模式       →  `patternToCronString(pattern)`
 *         · `once` 模式       →  `new Date(at)`（croner 内置的一次性触发）
 *   - 有效期 `startAt` / `stopAt` 一次性透传给 croner 的 `startAt` / `stopAt`；
 *   - `name` 为**可选**的纯展示字段：不参与调度、触发、重建判定，
 *     仅落盘 + 回传给客户端，供 UI 展示与用户侧查找使用。
 *
 * 生命周期约定：
 *   - `init()` 只从 `userDataDir('croner.json')` 加载配置并缓存到内存，**不启动调度**；
 *   - `start()` 按 `enabled && agentDir.trim() !== ''` 建立 Cron 实例；
 *   - `stop()` 停止全部调度，但条目列表与 `initialized` 标志保留，可再次 `start()`；
 *   - CRUD：**先落盘成功、再提交内存**，保证内存/磁盘不出现半提交状态；
 *   - 已 `start()` 时，CRUD 会**增量维护**对应 job（仅当影响调度结构的字段变化时重建）。
 *
 * 触发流程（与 `channels/messages/index.ts` 同构）：
 *   `ensureProjectByPath(agentDir)` → 构造 `SendMessagePayload` → `crpc_sendmessage`。
 *   各阶段拆分为独立的 try/catch，触发失败不向上抛，避免 Croner 侧出现未捕获异常。
 */

/**
 * 传给 croner `Cron` 构造器的 options（**结构化描述**）。
 *
 * 说明：
 *   - 不使用 `Parameters<typeof Cron>`：`Cron` 是类，`Parameters` 约束为
 *     `(...args: any) => any` 对 `typeof Cron` 不成立，会折叠为 `never`；
 *   - 直接用 `ConstructorParameters<typeof Cron>` 也依赖 croner 的 overload
 *     布局（若 2nd/3rd 位置都允许 options，会得到 `Function | CronOptions`
 *     这种联合，无法直接取到 options）；
 *   - 因此显式声明我们实际会用到的字段；只要这些字段是 croner 对应接受的
 *     子集且类型兼容，`new Cron(pattern, options, cb)` 即可编译通过，
 *     且对 croner 内部命名不耦合；
 *   - `catch` 的 `err` 用 `unknown`（而非 `any`）——croner 传入任意异常，
 *     我们通过 `instanceof Error` 显式梳理后再记录，避免 eslint 的
 *     `no-explicit-any` 报错，也避免函数参数隐式 any。
 */
type CronerOptions = {
    protect?: boolean;
    unref?: boolean;
    catch?: boolean | ((err: unknown) => void);
    startAt?: Date | string;
    stopAt?: Date | string;
};

/** 配置文件路径；复用 `userDataDir` 以对齐项目的目录约定。 */
function configFilePath(): string {
    return userDataDir('croner.json');
}

/**
 * 将 `CronerCronField` 序列化为 cron 表达式的一个字段串。
 *
 * - `*` → 原样输出；
 * - 值列表 → 去重 + 升序 + 逗号拼接；
 * - 空数组 → 抛错（schema 层 `min(1)` 已经拒绝空数组，此处为兜底）。
 */
function fieldToCronExpr(field: CronerCronField): string {
    if (field === '*') return '*';
    if (field.length === 0) {
        throw new Error('CronerCronField 不能是空数组；通配请使用 "*"');
    }
    const uniq = Array.from(new Set(field)).sort((a, b) => a - b);
    return uniq.join(',');
}

/**
 * 将结构化 `CronerCronPattern` 序列化为 croner 能解析的 cron 字符串。
 *
 *   - `second` 缺省时用 `[0]`（等价于 5 段式的"分 0 秒"语义）；
 *   - `year` 只在其为"具体值"时才写入 7 段式；缺省或 `'*'` 则输出 6 段式。
 */
function patternToCronString(p: CronerCronPattern): string {
    const parts: string[] = [
        fieldToCronExpr(p.second ?? [0]),
        fieldToCronExpr(p.minute),
        fieldToCronExpr(p.hour),
        fieldToCronExpr(p.dayOfMonth),
        fieldToCronExpr(p.month),
        fieldToCronExpr(p.dayOfWeek),
    ];
    if (p.year !== undefined && p.year !== '*') {
        parts.push(fieldToCronExpr(p.year));
    }
    return parts.join(' ');
}

/**
 * 校验一条 schedule；不合法抛错。
 *
 * - `cron` 模式：转成 cron 字符串后用 `Cron.validate` 二次校验；
 * - `once` 模式：时间戳由 schema 层保证为正整数，这里额外确认能解码为 Date。
 */
function assertScheduleValid(schedule: CronerSchedule): void {
    if (schedule.kind === 'cron') {
        const cronStr = patternToCronString(schedule.pattern);
        const r = Cron.validate(cronStr);
        if (!r.valid) {
            throw new Error(
                `无效的 cron pattern（来自结构化 pattern）：${r.message}`,
            );
        }
        return;
    }
    const d = new Date(schedule.at);
    if (Number.isNaN(d.getTime())) {
        throw new Error(`无效的 once 时间戳：${schedule.at}`);
    }
}

/** 校验有效期：仅当 startAt / stopAt 都提供时比较。 */
function assertRangeValid(entry: {
    startAt?: number;
    stopAt?: number;
}): void {
    if (
        entry.startAt !== undefined &&
        entry.stopAt !== undefined &&
        entry.startAt > entry.stopAt
    ) {
        throw new Error('startAt 必须不晚于 stopAt');
    }
}

/**
 * 读取配置文件并逐条校验。
 * - 文件不存在（ENOENT）→ 视为空列表，记 info，不抛错；
 * - JSON 顶层非数组 → 警告并视为空列表；
 * - 数组内单条非法 → 跳过并 warn，其余继续；
 * - 读取/解析异常 → 记 error 并返回空列表（避免拖垮应用启动）。
 */
async function readConfigFile(): Promise<CronerEntry[]> {
    const path = configFilePath();

    let content: string;
    try {
        content = await readFile(path, 'utf-8');
    } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
            Logger.info(`[croner] 配置文件不存在，按空列表处理：${path}`);
            return [];
        }
        Logger.error(
            `[croner] 读取配置文件失败：${e instanceof Error ? e.message : String(e)}`,
        );
        return [];
    }

    let data: unknown;
    try {
        data = JSON.parse(content);
    } catch (e) {
        Logger.error(
            `[croner] 解析配置文件失败：${e instanceof Error ? e.message : String(e)}`,
        );
        return [];
    }

    if (!Array.isArray(data)) {
        Logger.warn(`[croner] 配置文件格式错误（顶层非数组），按空列表处理`);
        return [];
    }

    const out: CronerEntry[] = [];
    for (let i = 0; i < data.length; i++) {
        const r = cronerEntrySchema.safeParse(data[i]);
        if (!r.success) {
            Logger.warn(
                `[croner] 忽略第 ${i} 项无效配置（schema）：${r.error.message}`,
            );
            continue;
        }
        // 除 schema 形状校验外，还需二次校验 schedule / 有效期
        try {
            assertScheduleValid(r.data.schedule);
            assertRangeValid(r.data);
        } catch (e) {
            Logger.warn(
                `[croner] 忽略第 ${i} 项（调度/有效期校验失败）：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            continue;
        }
        out.push(r.data);
    }
    return out;
}

/** 将条目数组写回配置文件（保留可读的 2 空格缩进）。 */
async function writeConfigFile(entries: CronerEntry[]): Promise<void> {
    const path = configFilePath();
    await writeFile(path, JSON.stringify(entries, null, 2), 'utf-8');
}

export class CronerManager implements CronerService {
    private entries: CronerEntry[] = [];
    private jobs = new Map<string, Cron>();
    private initialized = false;
    private started = false;

    /**
     * 从磁盘加载配置；**不启动调度**。幂等。
     *
     * 刻意不在 `CronerService` 接口上：它是启动编排方（`UnigenModule`）的事，
     * 运行时使用方只关心 `start` / `stop` / CRUD。
     */
    async init(): Promise<void> {
        if (this.initialized) return;
        this.entries = await readConfigFile();
        this.initialized = true;
        Logger.info(`[croner] 配置已加载，共 ${this.entries.length} 个条目`);
    }

    async start(): Promise<void> {
        if (this.started) return;

        // 兜底：调用方可能未经 init 直接 start
        if (!this.initialized) {
            await this.init();
        }

        this.started = true;
        for (const entry of this.entries) {
            if (entry.enabled && entry.agentDir.trim()) {
                this.schedule(entry.id);
            }
        }
        Logger.info(`[croner] 已启动，活跃 job 数：${this.jobs.size}`);
    }

    async stop(): Promise<void> {
        if (!this.started) return;
        this.started = false;

        for (const [id, job] of this.jobs) {
            try {
                job.stop();
            } catch (e) {
                Logger.warn(
                    `[croner] 停止 job 失败 id=${id}：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
            }
        }
        this.jobs.clear();
        Logger.info(`[croner] 已停止所有调度`);
    }

    list(): CronerEntry[] {
        return this.entries.map((e) => ({ ...e }));
    }

    get(id: string): CronerEntry | null {
        const found = this.entries.find((e) => e.id === id);
        return found ? { ...found } : null;
    }

    async create(input: CronerEntryInput): Promise<CronerEntry> {
        await this.ensureInitialized();
        assertScheduleValid(input.schedule);
        assertRangeValid(input);

        const entry: CronerEntry = {
            id: randomUUID(),
            name: input.name,
            enabled: input.enabled,
            schedule: input.schedule,
            agentDir: input.agentDir,
            message: input.message,
            startAt: input.startAt,
            stopAt: input.stopAt,
        };

        const next = [...this.entries, entry];
        // 先落盘成功、再提交内存：失败时不会产生"仅内存有、磁盘无"的半提交状态
        await writeConfigFile(next);
        this.entries = next;

        if (this.started && entry.enabled && entry.agentDir.trim()) {
            this.schedule(entry.id);
        }
        return { ...entry };
    }

    async update(input: CronerEntry): Promise<CronerEntry | null> {
        await this.ensureInitialized();
        assertScheduleValid(input.schedule);
        assertRangeValid(input);

        const idx = this.entries.findIndex((e) => e.id === input.id);
        if (idx < 0) return null;

        const prev = this.entries[idx];
        const updated: CronerEntry = {
            id: prev.id,
            name: input.name,
            enabled: input.enabled,
            schedule: input.schedule,
            agentDir: input.agentDir,
            message: input.message,
            startAt: input.startAt,
            stopAt: input.stopAt,
        };

        const next = [...this.entries];
        next[idx] = updated;
        await writeConfigFile(next);
        this.entries = next;

        if (this.started) {
            // 只有"影响调度结构"的字段变化才重建 job：
            //   - schedule：调度频率 / 单次时间变化，必须重建；
            //   - startAt / stopAt：有效期变化，必须重建（croner 据此决定触发窗口）；
            //   - enabled：启用/禁用决定了是否要存在 job；
            //   - agentDir：空 / 非空切换影响"是否应存在 job"；值变换也便于下次触发命中新路径。
            // 无需重建的字段：
            //   - message：触发回调通过 `findEntry(id)` 拿最新条目再读；
            //   - name：纯展示字段，不参与调度/触发。
            const scheduleChanged =
                JSON.stringify(prev.schedule) !==
                JSON.stringify(updated.schedule);
            const rangeChanged =
                prev.startAt !== updated.startAt ||
                prev.stopAt !== updated.stopAt;
            const needReschedule =
                scheduleChanged ||
                rangeChanged ||
                prev.enabled !== updated.enabled ||
                prev.agentDir !== updated.agentDir;

            if (needReschedule) {
                this.unschedule(updated.id);
                if (updated.enabled && updated.agentDir.trim()) {
                    this.schedule(updated.id);
                }
            }
        }
        return { ...updated };
    }

    async remove(id: string): Promise<boolean> {
        await this.ensureInitialized();
        const idx = this.entries.findIndex((e) => e.id === id);
        if (idx < 0) return false;

        const next = this.entries.filter((e) => e.id !== id);
        await writeConfigFile(next);
        this.entries = next;

        if (this.started) {
            this.unschedule(id);
        }
        return true;
    }

    // ------------------------------------------------------------------
    // 内部工具
    // ------------------------------------------------------------------

    /** 兜底初始化：CRUD 可能先于 `start()` 被调用（例如客户端启动后立即配置）。 */
    private async ensureInitialized(): Promise<void> {
        if (!this.initialized) await this.init();
    }

    private findEntry(id: string): CronerEntry | undefined {
        return this.entries.find((e) => e.id === id);
    }

    /**
     * 为指定 id 创建并登记 Cron 实例；已存在则先 `unschedule`。
     *
     * 关键选项：
     *   - `protect: true`：启用 overrun 保护，前一次未结束时不会堆积新触发；
     *   - `unref: true`  ：不阻止 Electron 主进程退出；
     *   - `startAt` / `stopAt`：有效期范围（由 croner 判定是否触发）；
     *   - `catch`       ：Croner 侧的异常兜底，避免任何异步逃逸影响调度循环。
     *
     * 说明：`once` 模式使用 croner 的 Date 触发方式（一次性），
     * 若触发时刻落在 `[startAt, stopAt]` 之外则由 croner 判定不触发。
     */
    private schedule(id: string): void {
        const entry = this.findEntry(id);
        if (!entry) return;

        this.unschedule(id);

        try {
            const options: CronerOptions = {
                protect: true,
                unref: true,
                catch: (err: unknown) => {
                    Logger.error(
                        `[croner] 触发器异常 id=${id}：` +
                        `${err instanceof Error ? err.message : String(err)}`,
                    );
                },
            };
            if (entry.startAt !== undefined) {
                options.startAt = new Date(entry.startAt);
            }
            if (entry.stopAt !== undefined) {
                options.stopAt = new Date(entry.stopAt);
            }

            // 通过 id 拿最新条目：message 可能在不重建 job 的情况下被改
            const callback = () => {
                const latest = this.findEntry(id);
                if (latest) {
                    void this.triggerEntry(latest);
                }
            };

            let job: Cron;
            if (entry.schedule.kind === 'cron') {
                const cronStr = patternToCronString(entry.schedule.pattern);
                job = new Cron(cronStr, options, callback);
            } else {
                // 单次触发：croner 的 Date pattern（一次性）
                job = new Cron(new Date(entry.schedule.at), options, callback);
            }
            this.jobs.set(id, job);
        } catch (e) {
            Logger.error(
                `[croner] 创建 job 失败 id=${id}：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }

    private unschedule(id: string): void {
        const job = this.jobs.get(id);
        if (!job) return;
        // 先从登记表中移除，再尝试 stop：保证登记表不会残留（stop 理论抛错概率极低）
        this.jobs.delete(id);
        try {
            job.stop();
        } catch (e) {
            Logger.warn(
                `[croner] 停止 job 失败 id=${id}：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }

    /**
     * 实际触发一次：打开项目 → 发送消息。
     *
     * 各阶段独立 try/catch，异常记录日志、不向上抛；
     * 与 `channels/messages/index.ts` 的处理风格保持一致。
     */
    private async triggerEntry(entry: CronerEntry): Promise<void> {
        const agentDir = entry.agentDir.trim();
        if (!agentDir) {
            Logger.warn(`[croner] 条目 ${entry.id} agentDir 为空，跳过触发`);
            return;
        }

        let project;
        try {
            project = await projectManager.ensureProjectByPath(agentDir);
        } catch (e) {
            Logger.error(
                `[croner] 打开项目失败 id=${entry.id} path=${agentDir}：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            return;
        }

        let payload;
        try {
            payload = sendMessagePayloadSchema.parse({ content: entry.message });
        } catch (e) {
            Logger.error(
                `[croner] 构造 sendmessage payload 失败 id=${entry.id}：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            return;
        }

        try {
            const result = await crpc_sendmessage(project, payload);
            if (
                !result ||
                typeof result !== 'object' ||
                typeof (result as { id?: unknown }).id !== 'string'
            ) {
                throw new Error('sendmessage 返回缺少 id');
            }
            Logger.info(
                `[croner] 触发成功 id=${entry.id} project=${agentDir}`,
            );
        } catch (e) {
            Logger.error(
                `[croner] sendmessage 失败 id=${entry.id} project=${agentDir}：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
        }
    }
}
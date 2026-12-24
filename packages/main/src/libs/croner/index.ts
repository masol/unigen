// packages/main/src/libs/croner/index.ts
import { projectManager } from '$libs/project/manager.js';
import { broadcast } from '$libs/utils/rpcevt.js';
import { userDataDir } from '$libs/utils/sys/dir.js';
import { crpc_sendmessage } from '$libs/utils/ui/crpc-shortcuts.js';
import {
    cronerEntrySchema,
    type CronerCreateInput,
    type CronerCronField,
    type CronerCronPattern,
    type CronerEntry,
    type CronerSchedule,
} from '$types/shared/api/croner.js';
import { sendMessagePayloadSchema } from '$types/shared/api/crpc.js';
import { Cron } from 'croner';
import Logger from 'electron-log/main.js';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import type { CronerListFilter, CronerService } from './api.js';

/**
 * Croner 服务实现。
 *
 * 设计约定（与客户端契约对齐）：
 *   - 客户端**不直接**操作 cron 字符串 —— API 层的 `schedule` 是结构化类型
 *     （见 `$types/shared/api/croner.ts`）；
 *   - 落盘也是**结构化**数据（保存结构化的 pattern，或原始 cron 字符串），
 *     因此本模块只需要「结构化 → croner 可用输入（cron string 或 Date）」的
 *     单向转换：
 *         · `cron`（结构化 pattern）    →  `patternToCronString(pattern)`
 *         · `cron_string`（原始字符串）  →  直接透传
 *         · `once` 模式              →  `new Date(at)`（croner 内置的一次性触发）
 *   - 有效期 `startAt` / `stopAt` 一次性透传给 croner 的 `startAt` / `stopAt`；
 *   - `name` 为**可选**的纯展示字段：不参与调度、触发、重建判定，
 *     仅落盘 + 回传给客户端，供 UI 展示与用户侧查找使用。
 *   - `session` 为**服务端托管字段**：
 *       · `create` 时可由服务端内部创建路径（`CronerCreateInput`，如
 *         `set_croner`）指定初始值；普通客户端入参（`CronerEntryInput`）
 *         不含该字段，缺省 undefined（= 使用触发时目标项目当前的 active 会话）；
 *       · `update` 时始终保留 `prev.session`（客户端即使传入也忽略）；
 *       · `trigger` 时透传到 `SendMessagePayload.session`。
 *     语义见 `$types/shared/api/croner.ts` 的 `session` 字段说明。
 *
 * 生命周期约定：
 *   - `init()` 只从 `userDataDir('croner.json')` 加载配置并缓存到内存，**不启动调度**；
 *   - `start()` 按 `enabled && agentDir.trim() !== '' && schedule 有未来触发时间`
 *     建立 Cron 实例；
 *   - `stop()` 停止全部调度，但条目列表与 `initialized` 标志保留，可再次 `start()`；
 *   - CRUD：**先落盘成功、再提交内存**，保证内存/磁盘不出现半提交状态；
 *   - 已 `start()` 时，CRUD 会**增量维护**对应 job（仅当影响调度结构的字段变化时重建）。
 *   - 条目状态变化后通过 `croner:changed` 广播给 renderer，由已打开的设置页刷新列表。
 *
 * 触发流程（与 `channels/messages/index.ts` 同构）：
 *   `ensureProjectByPath(agentDir)` → 构造 `SendMessagePayload`（透传 `session`）
 *   → `crpc_sendmessage`。各阶段拆分为独立的 try/catch，触发失败不向上抛，
 *   避免 Croner 侧出现未捕获异常。
 *
 * 写盘串行：
 *   CRUD / `disableEntries` 都走 `enqueueWrite()` 串行队列。原因见该方法的注释 ——
 *   并发写时后写覆盖先写会丢条目。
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

/** 主进程 → renderer 的条目变化事件名；与 evtbus 中的事件名保持一致。 */
const CRONER_CHANGED_EVENT = 'croner:changed';

type CronerChangedPayload = {
    reason: string;
    id?: string;
    ids?: string[];
};

/**
 * 通知所有窗口：croner 条目状态发生变化。
 *
 * 页面只在定时任务设置页打开时监听；收到后重新拉取列表。payload 目前只用于
 * 调试/埋点，页面不依赖其具体内容。
 */
function notifyCronerChanged(payload: CronerChangedPayload): void {
    broadcast({
        name: CRONER_CHANGED_EVENT,
        srcId: -1,
        payload,
    });
}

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
 * 从 `cron` / `cron_string` 形态统一得到 croner 可解析的 cron 字符串。
 * 仅对周期类 schedule 有效；`once` 模式不走此函数。
 *
 * **显式分支**：`cron` → 结构化 pattern 转字符串；`cron_string` → 直接透传。
 * 其它 kind 是 schema 层不应产出的形态 —— 这里抛出明确错误而不是继续访问
 * `schedule.cron`（会在 `schedule` 为非法形态时变成 `undefined.cron` 这种
 * 难以追踪的 TypeError）。上层调用方（`assertScheduleValid` / `hasFutureTrigger`
 * / `schedule`）均已有 try/catch 包裹。
 */
function cronScheduleToString(
    schedule: Exclude<CronerSchedule, { kind: 'once' }>,
): string {
    if (schedule.kind === 'cron') {
        return patternToCronString(schedule.pattern);
    }
    if (schedule.kind === 'cron_string') {
        return schedule.cron;
    }
    throw new Error(
        `未知的 schedule kind：${String((schedule as { kind?: unknown }).kind)}`,
    );
}

/** 按条目构造传给 croner 的 options。 */
function buildCronerOptions(
    entry: CronerEntry,
    catchFn?: (err: unknown) => void,
): CronerOptions {
    const options: CronerOptions = {
        protect: true,
        unref: true,
    };
    if (catchFn) {
        options.catch = catchFn;
    }
    if (entry.startAt !== undefined) {
        options.startAt = new Date(entry.startAt);
    }
    if (entry.stopAt !== undefined) {
        options.stopAt = new Date(entry.stopAt);
    }
    return options;
}

/**
 * 校验一条 schedule；不合法抛错。
 *
 * - 周期类（`cron` / `cron_string`）：转成 cron 字符串后用 `Cron.validate` 二次校验；
 * - `once` 模式：时间戳由 schema 层保证为正整数，这里额外确认能解码为 Date。
 */
function assertScheduleValid(schedule: CronerSchedule): void {
    if (schedule.kind === 'once') {
        const d = new Date(schedule.at);
        if (Number.isNaN(d.getTime())) {
            throw new Error(`无效的 once 时间戳：${schedule.at}`);
        }
        return;
    }
    const cronStr = cronScheduleToString(schedule);
    const r = Cron.validate(cronStr);
    if (!r.valid) {
        throw new Error(`无效的 cron 表达式：${r.message}`);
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
     * 写盘串行队列。
     *
     * 为什么需要：`create / update / remove / disableEntries` 都是
     * 「读当前 `this.entries` → 拼下一版 → `await writeConfigFile(next)` →
     *  提交内存」的三段式。若两个操作并发，二者都基于同一旧状态拼出 `next`，
     * 后写的那份会覆盖先写的 → 条目丢失。
     *
     * 用一个 Promise 队列把「写盘 + 提交内存」串行化。仅阻塞同类写入；
     * 与调度执行（job callback）无关 —— 触发时读的是 `this.entries`（内存
     * 已提交的最新值），不受此锁影响。
     */
    private writeQueue: Promise<void> = Promise.resolve();

    /**
     * 将一段会「读 latest entries → 写盘 → 提交内存」的任务按调用顺序排队。
     *
     * 约定：task 内部**不要**再嵌套调用 `enqueueWrite`（会死锁）—— 现有四个
     * 调用方（create / update / remove / disableEntries）都满足该约定。
     *
     * 任一 task 抛错时 `release()` 依然执行（finally），队列不会卡死。
     */
    private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
        const prev = this.writeQueue;
        let release!: () => void;
        this.writeQueue = new Promise<void>((resolve) => {
            release = resolve;
        });
        return (async (): Promise<T> => {
            await prev;
            try {
                return await task();
            } finally {
                release();
            }
        })();
    }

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

        // 自动停用无目标项目 / 已过期 once / 永远无法触发的 cron，并持久化
        const ineligible = await this.disableIneligibleEntries('start');

        this.started = true;
        for (const entry of this.entries) {
            if (!entry.enabled || entry.agentDir.trim() === '') continue;
            // 若自动停用落盘失败，仍不要为无效条目建 job
            if (ineligible.has(entry.id)) continue;
            this.schedule(entry.id);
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

    listByProject(
        projectPath: string,
        filter: CronerListFilter = {},
    ): CronerEntry[] {
        const normalizedPath = projectPath.trim();
        if (!normalizedPath) return [];

        return this.entries
            .filter(
                (entry) =>
                    entry.agentDir === normalizedPath &&
                    (filter.enabled === undefined ||
                        entry.enabled === filter.enabled),
            )
            .map((entry) => ({ ...entry }));
    }

    get(id: string): CronerEntry | null {
        const found = this.entries.find((e) => e.id === id);
        return found ? { ...found } : null;
    }

    async create(input: CronerCreateInput): Promise<CronerEntry> {
        await this.ensureInitialized();
        assertScheduleValid(input.schedule);
        assertRangeValid(input);

        return await this.enqueueWrite(async () => {
            let entry: CronerEntry = {
                id: randomUUID(),
                name: input.name,
                enabled: input.enabled,
                schedule: input.schedule,
                agentDir: input.agentDir,
                message: input.message,
                // session 由服务端托管：普通客户端入参不含该字段（缺省 undefined
                // = 使用触发时目标项目当前的 active 会话）；服务端内部创建路径
                // 可通过 CronerCreateInput 指定初始值（如 set_croner）。
                session: input.session,
                startAt: input.startAt,
                stopAt: input.stopAt,
            };
            entry = this.normalizeEnabled(entry);

            const next = [...this.entries, entry];
            // 先落盘成功、再提交内存：失败时不会产生"仅内存有、磁盘无"的半提交状态
            await writeConfigFile(next);
            this.entries = next;

            if (this.started && entry.enabled) {
                this.schedule(entry.id);
            }
            notifyCronerChanged({ reason: 'create', id: entry.id });
            return { ...entry };
        });
    }

    async update(input: CronerEntry): Promise<CronerEntry | null> {
        await this.ensureInitialized();
        assertScheduleValid(input.schedule);
        assertRangeValid(input);

        return await this.enqueueWrite(
            async (): Promise<CronerEntry | null> => {
                const idx = this.entries.findIndex((e) => e.id === input.id);
                if (idx < 0) return null;

                const prev = this.entries[idx];
                let updated: CronerEntry = {
                    id: prev.id,
                    name: input.name,
                    enabled: input.enabled,
                    schedule: input.schedule,
                    agentDir: input.agentDir,
                    message: input.message,
                    // `session` 是服务端托管字段 —— 客户端不可修改，
                    // 因此始终沿用上一个值（`prev.session`）。即使调用方传入
                    // `input.session` 也不会生效（`CronerEntry` 类型上该字段
                    // 可选，语义上只读）。
                    session: prev.session,
                    startAt: input.startAt,
                    stopAt: input.stopAt,
                };
                updated = this.normalizeEnabled(updated);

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
                    //   - name：纯展示字段，不参与调度/触发；
                    //   - session：同上，仅用于触发时报文透传，触发回调读的是
                    //     最新条目（`findEntry(id)`），无需重建 job 即可生效。
                    //     （当前 session 由服务端托管，update 时也不允许变更。）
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
                        if (updated.enabled) {
                            this.schedule(updated.id);
                        }
                    }
                }
                notifyCronerChanged({ reason: 'update', id: updated.id });
                return { ...updated };
            },
        );
    }

    async remove(id: string): Promise<boolean> {
        await this.ensureInitialized();
        return await this.enqueueWrite(async () => {
            const idx = this.entries.findIndex((e) => e.id === id);
            if (idx < 0) return false;

            const next = this.entries.filter((e) => e.id !== id);
            await writeConfigFile(next);
            this.entries = next;

            if (this.started) {
                this.unschedule(id);
            }
            notifyCronerChanged({ reason: 'remove', id });
            return true;
        });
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
     * 条目是否处于「可运行的最低条件」：
     *   - enabled=true；
     *   - agentDir 非空；
     *   - schedule 在 now 之后仍有触发机会。
     */
    private isEntryRunnable(
        entry: CronerEntry,
        now = Date.now(),
    ): boolean {
        if (!entry.enabled) return false;
        if (entry.agentDir.trim() === '') return false;
        return this.hasFutureTrigger(entry, now);
    }

    /**
     * 规范化 enabled：不能运行但仍被标为 enabled 的条目自动置为 false。
     * 仅改内存对象，落盘由调用方完成。
     */
    private normalizeEnabled(
        entry: CronerEntry,
        now = Date.now(),
    ): CronerEntry {
        if (!entry.enabled) return entry;
        if (this.isEntryRunnable(entry, now)) return entry;
        return { ...entry, enabled: false };
    }

    /**
     * 判断 schedule 在 now 之后是否还有触发机会。
     *
     * - `once`：触发时间必须晚于 now，且落在 [startAt, stopAt] 内；
     * - 周期类（`cron` / `cron_string`）：用临时 Cron 实例查询 `nextRun()`；
     *   null 表示永远不会有下一次触发（例如每年 2 月 30 日、或 stopAt 已过期）。
     */
    private hasFutureTrigger(
        entry: CronerEntry,
        now = Date.now(),
    ): boolean {
        if (entry.schedule.kind === 'once') {
            const at = entry.schedule.at;
            if (!Number.isFinite(at) || at <= now) return false;
            if (entry.startAt !== undefined && at < entry.startAt) return false;
            if (entry.stopAt !== undefined && at > entry.stopAt) return false;
            return true;
        }

        let job: Cron | null = null;
        try {
            const options = buildCronerOptions(entry);
            job = new Cron(
                cronScheduleToString(entry.schedule),
                options,
                () => { },
            );
            const next = job.nextRun();
            return next instanceof Date && !Number.isNaN(next.getTime());
        } catch (e) {
            Logger.warn(
                `[croner] 判定未来触发时间失败 id=${entry.id}：` +
                `${e instanceof Error ? e.message : String(e)}`,
            );
            return false;
        } finally {
            if (job) {
                try {
                    job.stop();
                } catch (e) {
                    Logger.warn(
                        `[croner] 停止临时 job 失败 id=${entry.id}：` +
                        `${e instanceof Error ? e.message : String(e)}`,
                    );
                }
            }
        }
    }

    /**
     * 扫描并停用所有 enabled 但已不可运行的条目，持久化并广播。
     *
     * 返回值是本次判定为不可运行的 id 集合。即使落盘失败，调用方也可据此
     * 避免为无效条目创建 job。
     */
    private async disableIneligibleEntries(
        reason: string,
    ): Promise<Set<string>> {
        const now = Date.now();
        const ineligible = new Set<string>();

        for (const entry of this.entries) {
            if (entry.enabled && !this.isEntryRunnable(entry, now)) {
                ineligible.add(entry.id);
            }
        }

        if (ineligible.size > 0) {
            try {
                await this.disableEntries(ineligible, reason);
            } catch (e) {
                Logger.error(
                    `[croner] 自动停用无效条目失败（${reason}）：` +
                    `${e instanceof Error ? e.message : String(e)}`,
                );
            }
        }

        return ineligible;
    }

    /**
     * 将指定 id 中仍为 enabled=true 的条目置为 false，先落盘再提交内存，
     * 停止对应 job，并广播变化。
     *
     * 走 `enqueueWrite` 串行 —— 否则与并发的 create/update/remove 会互相
     * 覆盖。`idSet` 的判空在 task 外，避免空操作也排队；task 内重新读
     * `this.entries`，确保看到最新的（已在前面排队的任务提交过的）状态。
     */
    private async disableEntries(
        ids: Iterable<string>,
        reason: string,
    ): Promise<boolean> {
        const idSet = new Set(ids);
        if (idSet.size === 0) return false;

        return await this.enqueueWrite(async () => {
            const disabledIds: string[] = [];
            const next = this.entries.map((entry) => {
                if (!idSet.has(entry.id) || !entry.enabled) return entry;
                disabledIds.push(entry.id);
                return { ...entry, enabled: false };
            });

            if (disabledIds.length === 0) return false;

            // 先落盘、再提交内存，避免内存/磁盘不一致。若落盘失败直接向
            // 上抛，由调用方决定如何记录；内存维持原样。
            await writeConfigFile(next);
            this.entries = next;

            // 落盘成功后立即停止对应 job，防止 croner 下一个 tick 命中已
            // 停用条目。
            for (const id of disabledIds) {
                this.unschedule(id);
            }

            notifyCronerChanged({
                reason,
                id: disabledIds.length === 1 ? disabledIds[0] : undefined,
                ids: disabledIds,
            });
            return true;
        });
    }

    /**
     * 为指定 id 创建并登记 Cron 实例；已存在则先 `unschedule`。
     *
     * 关键选项：
     *   - `protect: true`：启用 overrun 保护，前一次未结束时不会堆积新触发；
     *     ⚠ 该保护依赖 **callback 返回 Promise** —— 详见下面的 callback 实现。
     *   - `unref: true`  ：不阻止 Electron 主进程退出；
     *   - `startAt` / `stopAt`：有效期范围（由 croner 判定是否触发）；
     *   - `catch`       ：Croner 侧的异常兜底，避免任何异步逃逸影响调度循环。
     *
     * 额外兜底：
     *   - 入口处再做一次 `isEntryRunnable()` —— 上层调用方可能传入尚可
     *     运行但调用瞬间恰好过期的条目，避免建立"永不触发"的 job；
     *   - `once` 模式触发后，croner 会自动停止该 job，但我们还要把条目
     *     的 `enabled` 置为 false 并落盘（否则设置页里会出现「已启用但
     *     已执行完成」的误导状态）。
     */
    private schedule(id: string): void {
        const entry = this.findEntry(id);
        if (!entry) return;

        if (!this.isEntryRunnable(entry)) {
            Logger.warn(`[croner] 条目 ${id} 不可运行，跳过调度`);
            return;
        }

        this.unschedule(id);

        try {
            const options = buildCronerOptions(entry, (err: unknown) => {
                Logger.error(
                    `[croner] 触发器异常 id=${id}：` +
                    `${err instanceof Error ? err.message : String(err)}`,
                );
            });

            // 通过 id 拿最新条目：message / session 可能在不重建 job 的情况下被改。
            //
            // **重要**：必须把 `triggerEntry` 返回的 Promise `return` 出去 ——
            // croner 的 `protect: true` 只对「callback 返回 Promise」的调用生效
            // （croner 6+ 行为）。原实现 `void this.triggerEntry(...)` 让本次
            // 回调看起来是"同步返回"，下一次触发会与上一次重叠，overrun 保护
            // 形同虚设。改回返回 Promise，与 `protect: true` 的实际语义对齐。
            const callback = () => {
                const latest = this.findEntry(id);
                if (!latest) return;

                const triggerPromise = this.triggerEntry(latest);

                // once 模式：croner 内部会在触发后停止该 job；为了让
                // 持久态与 UI 一致，这里主动置 enabled=false 并落盘。
                // 该清理与 triggerEntry 正交（无内存写冲突），独立 fire-and-forget。
                if (latest.schedule.kind === 'once') {
                    void this.disableEntries([id], 'once-fired').catch((e) => {
                        Logger.error(
                            `[croner] once 触发后停用失败 id=${id}：` +
                            `${e instanceof Error ? e.message : String(e)}`,
                        );
                    });
                }

                return triggerPromise;
            };

            let job: Cron;
            if (entry.schedule.kind === 'once') {
                // 单次触发：croner 的 Date pattern（一次性）
                job = new Cron(new Date(entry.schedule.at), options, callback);
            } else {
                // 周期类（结构化 pattern 或原始 cron 字符串）
                job = new Cron(
                    cronScheduleToString(entry.schedule),
                    options,
                    callback,
                );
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
     *
     * `session` 透传：`SendMessagePayload.session` 语义：
     *   - undefined / 空字符串 → 使用当前 active 会话；
     *   - "new" → 新建会话；
     *   - 其他字符串 → 指定的会话 ID。
     * 本方法通过条件展开保证：`entry.session` 为空时不传字段（与旧行为一致），
     * 有值时透传给下游。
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
            // 若 entry.session 有值（非 undefined / 非空字符串），透传给
            // SendMessagePayload.session；否则省略该字段，语义等同于
            // 「使用当前 active 会话」（与旧行为保持一致）。
            payload = sendMessagePayloadSchema.parse({
                content: entry.message,
                ...(entry.session ? { session: entry.session } : {}),
            });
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
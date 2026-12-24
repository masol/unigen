// packages/renderer/src/lib/store/croner/cronerSchedule.ts
//
// 调度语义 <-> 表单数据 / 人类可读描述 的纯函数工具。
//
// 支持的范围（与 WorkBuddy 的 "重复" 语义对齐后裁剪）：
//   - `once`（单次）
//   - `interval`（每 N 小时，整点对齐；N 只取可整除 24 的值）
//   - `daily`（每天）
//   - `weekly`（每周，星期可多选）
//   - `monthly`（每月，日期可多选）
//   - `yearly`（每年，月份 + 日期可多选）
//
// 刻意**不支持** WorkBuddy 中的 "每双周"：cron 的 `dayOfWeek` 只是"周内某天"，
// 无法表达 14 天周期；近似表达式会写出"跑得出但不期望"的配置。
// 若确需支持，应扩展 `CronerCronPattern`（如加 `weekOffset`）后再加分支。
//
// **关于 `cron_string` 类型**：
//   服务端契约里 `CronerSchedule` 除了 `once` 和结构化 `cron` 之外，还有第三种
//   形态 `cron_string`（原始 cron 表达式）。它可能来自：
//     · LLM 通过工具设置的原始 cron；
//     · 用户手改 croner.json；
//     · 未来版本新增的可表达但 UI 暂不能结构化的形态。
//   本文件的**所有**四处函数（`describeSchedule`、`isExpressibleSchedule`、
//   `scheduleToFormData`、`scheduleIconKind`）都必须显式处理 `cron_string`，
//   否则会走 `schedule.pattern` 解引用 `undefined` → 渲染层整个崩掉。
//   这是一类**可用于破坏界面打开**的缺陷 —— 后续新增 schedule kind 时务必
//   一一对应补分支。

import type {
    CronerCronField,
    CronerCronPattern,
    CronerSchedule,
} from '@app/main/types';

/** 调度在 UI 中的语义类型。 */
export type ScheduleKind =
    | 'once'
    | 'interval'
    | 'daily'
    | 'weekly'
    | 'monthly'
    | 'yearly';

/** 编辑对话框的表单数据（本地时区的"日期 + 时刻"表达）。 */
export interface ScheduleFormData {
    kind: ScheduleKind;
    /** 单次执行日期（`YYYY-MM-DD`）。仅 kind === 'once' 使用。 */
    date: string;
    /** 执行时刻的「时」（0-23）。interval 模式不使用（固定 0）。 */
    hour: number;
    /** 执行时刻的「分」（0-59）。interval 模式不使用（固定 0）。 */
    minute: number;
    /** 每周模式：星期几（0 = 周日, 1 = 周一, ..., 6 = 周六）。 */
    weekdays: number[];
    /** 每月 / 每年模式：几号（1-31）。 */
    days: number[];
    /** 每年模式：几月（1-12）。 */
    months: number[];
    /** 间隔模式：每 N 小时（整除 24）。 */
    intervalHours: number;
}

/**
 * 间隔模式可选的小时数枚举。
 *
 * 只暴露能整除 24 的值 —— 这样 cron 的 `hour` 字段枚举后，每天内相邻触发
 * 间隔严格相等（不会出现"末段被压缩"的怪异行为）。
 * 1 = 每小时；24 会退化为"每天 00:00"，由 daily 承接，不在列表内。
 */
export const INTERVAL_HOURS_ALLOWED: readonly number[] = [1, 2, 3, 4, 6, 8, 12];

/** 星期几的中文简称（下标 0 = 周日）。 */
export const WEEKDAY_LABEL: readonly string[] = [
    '周日',
    '周一',
    '周二',
    '周三',
    '周四',
    '周五',
    '周六',
];

/** 月份的中文简称（下标 0 = 1 月；schema 对外用 1-12）。 */
export const MONTH_LABEL: readonly string[] = [
    '1 月',
    '2 月',
    '3 月',
    '4 月',
    '5 月',
    '6 月',
    '7 月',
    '8 月',
    '9 月',
    '10 月',
    '11 月',
    '12 月',
];

// ----------------------------------------------------------------------
// 日期 / 时间工具
// ----------------------------------------------------------------------

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

/** 把本地时区的 `Date` 格式化为 `YYYY-MM-DD`。 */
export function formatDate(d: Date): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 把本地时区的 `Date` 格式化为 `HH:MM`。 */
export function formatTime(d: Date): string {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 把本地时区的 `Date` 格式化为 `YYYY-MM-DD HH:MM`。 */
export function formatDateTime(d: Date): string {
    return `${formatDate(d)} ${formatTime(d)}`;
}

/**
 * 把 `YYYY-MM-DD` + h/m 组合成本地时区时间戳（Unix epoch ms）。
 * 无法解析时返回 `null`。
 */
export function combineDateTime(
    date: string,
    hour: number,
    minute: number,
): number | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const [y, m, d] = date.split('-').map((s) => Number(s));
    const dt = new Date(y, m - 1, d, hour, minute, 0, 0);
    if (Number.isNaN(dt.getTime())) return null;
    return dt.getTime();
}

/** 从时间戳取出本地时区的 `YYYY-MM-DD` + h/m。 */
export function splitDateTime(ts: number): {
    date: string;
    hour: number;
    minute: number;
} {
    const d = new Date(ts);
    return {
        date: formatDate(d),
        hour: d.getHours(),
        minute: d.getMinutes(),
    };
}

// ----------------------------------------------------------------------
// CronerCronField 读取工具
// ----------------------------------------------------------------------

function isWildcard(field: CronerCronField): boolean {
    return field === '*';
}

function asArray(field: CronerCronField): number[] | null {
    return Array.isArray(field) ? field : null;
}

/**
 * 从字段中取"唯一值"，如 `[5]` -> `5`；否则返回 `null`。
 * 用于判断 hour / minute 是否是单一时刻（UI 目前只支持单一时刻）。
 */
function singleValue(field: CronerCronField): number | null {
    if (field === '*') return null;
    return field.length === 1 ? field[0] : null;
}

function isIntegerRange(n: number, min: number, max: number): boolean {
    return Number.isInteger(n) && n >= min && n <= max;
}

/** 规范化 dayOfWeek：7 与 0 均表示周日，统一到 0。 */
function normalizeWeekday(d: number): number {
    return d === 7 ? 0 : d;
}

// ----------------------------------------------------------------------
// FormData <-> Schedule
// ----------------------------------------------------------------------

/**
 * 默认表单数据（新建对话框初始状态）。
 *
 * 时刻默认取**当前时刻** —— 新建一条"单次 / 每天 / 每周 / ……"时，用户第一
 * 时间看到的时刻就是"现在"，比硬编码 09:00 更直观；且用户可直接在此基础
 * 上做最小调整（对"每天此刻执行"这一常见诉求尤其顺手）。
 */
export function defaultScheduleFormData(): ScheduleFormData {
    const now = new Date();
    return {
        kind: 'daily',
        date: formatDate(now),
        hour: now.getHours(),
        minute: now.getMinutes(),
        weekdays: [1],
        days: [1],
        months: [1],
        intervalHours: 6,
    };
}

/**
 * 表单数据 → 服务端 `CronerSchedule`。
 *
 * 校验失败返回 `null`（由调用方决定如何提示）。
 */
export function formDataToSchedule(
    data: ScheduleFormData,
): CronerSchedule | null {
    if (data.kind === 'once') {
        if (!isIntegerRange(data.hour, 0, 23)) return null;
        if (!isIntegerRange(data.minute, 0, 59)) return null;
        const at = combineDateTime(data.date, data.hour, data.minute);
        if (at === null) return null;
        return { kind: 'once', at };
    }

    if (data.kind === 'interval') {
        if (!INTERVAL_HOURS_ALLOWED.includes(data.intervalHours)) return null;
        const n = data.intervalHours;
        const hourField: CronerCronField =
            n === 1
                ? '*'
                : Array.from({ length: 24 / n }, (_, i) => i * n);
        return {
            kind: 'cron',
            pattern: {
                second: [0],
                minute: [0],
                hour: hourField,
                dayOfMonth: '*',
                month: '*',
                dayOfWeek: '*',
            },
        };
    }

    // daily / weekly / monthly / yearly 都要求合法的 hour / minute
    if (!isIntegerRange(data.hour, 0, 23)) return null;
    if (!isIntegerRange(data.minute, 0, 59)) return null;

    const basePattern = {
        second: [0] as CronerCronField,
        minute: [data.minute] as CronerCronField,
        hour: [data.hour] as CronerCronField,
    };

    if (data.kind === 'daily') {
        return {
            kind: 'cron',
            pattern: {
                ...basePattern,
                dayOfMonth: '*',
                month: '*',
                dayOfWeek: '*',
            },
        };
    }

    if (data.kind === 'weekly') {
        const weekdays = [...new Set(data.weekdays.map(normalizeWeekday))]
            .filter((d) => d >= 0 && d <= 6)
            .sort((a, b) => a - b);
        if (weekdays.length === 0) return null;
        return {
            kind: 'cron',
            pattern: {
                ...basePattern,
                dayOfMonth: '*',
                month: '*',
                dayOfWeek: weekdays,
            },
        };
    }

    if (data.kind === 'monthly') {
        const days = [...new Set(data.days)]
            .filter((d) => d >= 1 && d <= 31)
            .sort((a, b) => a - b);
        if (days.length === 0) return null;
        return {
            kind: 'cron',
            pattern: {
                ...basePattern,
                dayOfMonth: days,
                month: '*',
                dayOfWeek: '*',
            },
        };
    }

    // yearly
    const months = [...new Set(data.months)]
        .filter((m) => m >= 1 && m <= 12)
        .sort((a, b) => a - b);
    const days = [...new Set(data.days)]
        .filter((d) => d >= 1 && d <= 31)
        .sort((a, b) => a - b);
    if (months.length === 0 || days.length === 0) return null;
    return {
        kind: 'cron',
        pattern: {
            ...basePattern,
            dayOfMonth: days,
            month: months,
            dayOfWeek: '*',
        },
    };
}

/**
 * 判断 schedule 是否是"每 N 小时"模式；返回步长 N，否则返回 null。
 *
 * 硬性约束（与 INTERVAL_HOURS_ALLOWED 对齐）：
 *   - 目标字段仅 hour，day / month / dow 全通配；
 *   - minute 必须为 0，second 若存在必须为 [0]；
 *   - hour === '*' 视为 N=1；否则必须是 [0, N, 2N, ...]，且 N 整除 24。
 *
 * 注意：`cron_string` 会在此直接返回 null（`kind !== 'cron'` 判定）。
 * 因此 `detectInterval` 自身对 `cron_string` 是安全的 —— 但**调用方**在
 * 它返回 null 之后不能再触碰 `schedule.pattern`，否则会 crash。这是本次
 * 修复的核心约束。
 */
function detectInterval(schedule: CronerSchedule): number | null {
    if (schedule.kind !== 'cron') return null;
    const p = schedule.pattern;
    if (
        !isWildcard(p.dayOfMonth) ||
        !isWildcard(p.month) ||
        !isWildcard(p.dayOfWeek)
    ) {
        return null;
    }
    if (singleValue(p.minute) !== 0) return null;

    if (p.second !== undefined) {
        const sec = asArray(p.second);
        if (!sec || sec.length !== 1 || sec[0] !== 0) return null;
    }

    if (p.hour === '*') return 1;

    const hours = asArray(p.hour);
    if (!hours || hours.length < 2) return null;
    const sorted = [...hours].sort((a, b) => a - b);
    if (sorted[0] !== 0) return null;
    const step = sorted[1] - sorted[0];
    if (step < 1 || 24 % step !== 0) return null;

    for (let i = 0; i < sorted.length; i++) {
        if (sorted[i] !== i * step) return null;
    }
    if (sorted[sorted.length - 1] + step < 24) return null;

    return step;
}

/**
 * `CronerSchedule` → 表单数据（编辑时预填）。
 *
 * 面对无法解析的 schedule（如手动编辑 croner.json 写入的复杂 pattern），
 * 回退到 `defaultScheduleFormData()` —— 打开对话框仍是合法表单；
 * 与 `CronerEditDialog` 的 `isExpressibleSchedule()` 检查配合，UI 上会
 * 提示"保存后会覆盖原调度"，避免用户在不知情下丢失自定义表达式。
 *
 * **必须校验 `schedule.kind`**：若传入 `cron_string` 而我们直接访问
 * `schedule.pattern`，会在运行时读到 `undefined` → 抛 `Cannot read
 * properties of undefined (reading 'minute')` → 渲染层整个崩掉。这是
 * 曾经出过实际事故的路径（详见文件顶部注释）。
 *
 * 严格的判别联合窄化后（`schedule.kind !== 'cron'` 早退），后续
 * `schedule.pattern` 的类型才成立。
 */
export function scheduleToFormData(
    schedule: CronerSchedule,
): ScheduleFormData {
    const fallback = defaultScheduleFormData();

    if (schedule.kind === 'once') {
        const { date, hour, minute } = splitDateTime(schedule.at);
        return {
            ...fallback,
            kind: 'once',
            date,
            hour,
            minute,
        };
    }

    // `cron_string`：原始 cron 表达式 —— 本 UI 无法结构化还原，回退默认值。
    // 也顺带挡住后续 `schedule.pattern` 的类型窄化路径（TS 类型上
    // `CronerSchedule` 是判别联合，narrow 后会走到 `cron` 分支）。
    // 编辑对话框会通过 `isExpressibleSchedule` 拦下并展示警告。
    if (schedule.kind !== 'cron') {
        return fallback;
    }

    const intervalStep = detectInterval(schedule);
    if (intervalStep !== null) {
        return { ...fallback, kind: 'interval', intervalHours: intervalStep };
    }

    const p: CronerCronPattern = schedule.pattern;

    const hour = singleValue(p.hour);
    const minute = singleValue(p.minute);

    // hour / minute 不是单一值 —— 非本 UI 支持的形态，退化
    if (hour === null || minute === null) {
        return fallback;
    }

    const domWildcard = isWildcard(p.dayOfMonth);
    const monthWildcard = isWildcard(p.month);
    const dowWildcard = isWildcard(p.dayOfWeek);

    // 每天
    if (domWildcard && monthWildcard && dowWildcard) {
        return { ...fallback, kind: 'daily', hour, minute };
    }

    // 每周
    if (domWildcard && monthWildcard && !dowWildcard) {
        const weekdays = asArray(p.dayOfWeek);
        if (weekdays) {
            const filtered = weekdays
                .map(normalizeWeekday)
                .filter((d) => d >= 0 && d <= 6);
            if (filtered.length > 0) {
                return {
                    ...fallback,
                    kind: 'weekly',
                    hour,
                    minute,
                    weekdays: Array.from(new Set(filtered)).sort(
                        (a, b) => a - b,
                    ),
                };
            }
        }
    }

    // 每月
    if (!domWildcard && monthWildcard && dowWildcard) {
        const days = asArray(p.dayOfMonth);
        if (days) {
            const filtered = days.filter((d) => d >= 1 && d <= 31);
            if (filtered.length > 0) {
                return {
                    ...fallback,
                    kind: 'monthly',
                    hour,
                    minute,
                    days: filtered,
                };
            }
        }
    }

    // 每年
    if (!domWildcard && !monthWildcard && dowWildcard) {
        const months = asArray(p.month);
        const days = asArray(p.dayOfMonth);
        if (months && days) {
            const fMonths = months.filter((m) => m >= 1 && m <= 12);
            const fDays = days.filter((d) => d >= 1 && d <= 31);
            if (fMonths.length > 0 && fDays.length > 0) {
                return {
                    ...fallback,
                    kind: 'yearly',
                    hour,
                    minute,
                    months: fMonths,
                    days: fDays,
                };
            }
        }
    }

    // 无法完整表达 —— 回退默认值
    return fallback;
}

// ----------------------------------------------------------------------
// 人类可读描述
// ----------------------------------------------------------------------

/**
 * 判断 schedule 是否「当前不可运行」，返回人类可读的原因；可运行返回 null。
 *
 * 与服务端 `hasFutureTrigger()` 语义**对齐**（但更保守：仅覆盖能纯前端判定
 * 的"必然不可运行"场景）。服务端始终是最终权威 —— 客户端判定只用于：
 *   - 在用户点「启用」时**即时**给出视觉反馈（toast），不用先绕一次 RPC；
 *   - 编辑对话框 submit 后，若回执意外 `enabled=false`，也能给出原因。
 *
 * 判定范围（与服务端 `hasFutureTrigger` 一致）：
 *   - `once`：时间戳必须晚于 now，且在 [startAt, stopAt] 内；
 *   - `cron` / `cron_string`：stopAt 已过期 → 必然无法触发（croner 的
 *     nextRun 返回 null）。（其他 cron 语义，例如"2 月 30 日"这类永不命中
 *     的表达式，客户端判不出来，留给服务端 —— 这也是为什么 toggleEnabled
 *     还需要在收到服务端回执后**再检查一次** `result.enabled`。）
 *
 * **恰好对 `cron_string` 安全**：本函数对 `cron_string` 不做 `schedule.pattern`
 * 访问（只判 stopAt）—— 因此 `cron_string` 走这条路径不会崩溃。这是设计上
 * 有意为之：不能因判不出来就误伤。
 *
 * @param now 当前时间戳（毫秒）；默认 `Date.now()`，便于单元测试注入。
 */
export function detectUnrunnableReason(
    schedule: CronerSchedule,
    startAt?: number,
    stopAt?: number,
    now: number = Date.now(),
): string | null {
    if (schedule.kind === 'once') {
        if (!Number.isFinite(schedule.at)) {
            return '单次执行时间无效';
        }
        if (schedule.at <= now) return '单次执行时间已过';
        if (startAt !== undefined && schedule.at < startAt) {
            return '单次执行时间早于生效日期';
        }
        if (stopAt !== undefined && schedule.at > stopAt) {
            return '单次执行时间晚于过期日期';
        }
        return null;
    }

    // cron / cron_string：仅判定「stopAt 已过期」这种必然不会触发的场景。
    if (stopAt !== undefined && stopAt <= now) {
        return '有效期已过期';
    }
    return null;
}

/**
 * 把 `CronerSchedule` 转成简短的可读字符串，用于卡片展示。
 *
 * 输出示例：
 *   - once        → "2030-03-01 08:30 单次执行"
 *   - interval    → "每 6 小时" / "每小时"
 *   - daily       → "每天 08:30"
 *   - weekly      → "每周 周一、周三 08:30"
 *   - monthly     → "每月 1、15 日 08:30"
 *   - yearly      → "每年 1、3 月 1、15 日 08:30"
 *   - cron_string → 返回原始 cron 表达式（如 "*\/5 * * * * "）
    * - 其他        → "自定义调度"
        *
 * ** 必须处理`cron_string` **：否则会走 `schedule.pattern` 读`undefined.hour`
    * → 渲染层崩溃（曾出过事故）。空字符串也退化到"自定义调度"，避免卡片
        * 显示空白。
 */
export function describeSchedule(schedule: CronerSchedule): string {
    if (schedule.kind === 'once') {
        return `${formatDateTime(new Date(schedule.at))} 单次执行`;
    }

    if (schedule.kind !== 'cron') {
        // `cron_string` —— 返回原始 cron 表达式。
        // card 侧以 `font-mono` 渲染 + title 展示完整值，用户能看出是 cron 语法。
        // 空字符串时退化到"自定义调度"，避免卡片显示空白。
        return schedule.cron || '自定义调度';
    }

    const interval = detectInterval(schedule);
    if (interval !== null) {
        return interval === 1 ? '每小时' : `每 ${interval} 小时`;
    }

    const p = schedule.pattern;
    const hour = singleValue(p.hour);
    const minute = singleValue(p.minute);
    if (hour === null || minute === null) {
        return '自定义调度';
    }
    const timeStr = `${pad2(hour)}:${pad2(minute)}`;

    const domWildcard = isWildcard(p.dayOfMonth);
    const monthWildcard = isWildcard(p.month);
    const dowWildcard = isWildcard(p.dayOfWeek);

    if (domWildcard && monthWildcard && dowWildcard) {
        return `每天 ${timeStr}`;
    }

    if (domWildcard && monthWildcard && !dowWildcard) {
        const weekdays = asArray(p.dayOfWeek);
        if (weekdays && weekdays.length > 0) {
            const labels = weekdays
                .map(normalizeWeekday)
                .filter((d) => d >= 0 && d <= 6)
                .slice()
                .sort((a, b) => a - b)
                .map((d) => WEEKDAY_LABEL[d] ?? String(d));
            if (labels.length > 0) {
                return `每周 ${labels.join('、')} ${timeStr}`;
            }
        }
    }

    if (!domWildcard && monthWildcard && dowWildcard) {
        const days = asArray(p.dayOfMonth);
        if (days && days.length > 0) {
            const sorted = days.slice().sort((a, b) => a - b);
            return `每月 ${sorted.join('、')} 日 ${timeStr}`;
        }
    }

    if (!domWildcard && !monthWildcard && dowWildcard) {
        const months = asArray(p.month);
        const days = asArray(p.dayOfMonth);
        if (months && months.length > 0 && days && days.length > 0) {
            const m = months
                .slice()
                .sort((a, b) => a - b)
                .join('、');
            const d = days
                .slice()
                .sort((a, b) => a - b)
                .join('、');
            return `每年 ${m} 月 ${d} 日 ${timeStr}`;
        }
    }

    return '自定义调度';
}

/**
 * 判断 schedule 是否是本 UI 能完整表达并被 `scheduleToFormData` 完整还原
 * 的形态。用于编辑对话框提示"原调度将被覆盖"。
 *
 * 注意最小化原则：任何不能还原的形态都必须返回 false，
 * 否则会出现"无警告地丢失用户的自定义表达式"。
 *
 * **必须处理 `cron_string`**：它永远是 lossy 的（UI 不能结构化表达原始 cron
 * 字符串），必须返回 false，让编辑对话框弹出警告。
 */
export function isExpressibleSchedule(schedule: CronerSchedule): boolean {
    if (schedule.kind === 'once') return true;
    // `cron_string` 永远无法被本 UI 完整表达 —— 明确返回 false。
    if (schedule.kind !== 'cron') return false;

    if (detectInterval(schedule) !== null) return true;

    const p = schedule.pattern;
    const hour = singleValue(p.hour);
    const minute = singleValue(p.minute);
    if (hour === null || minute === null) return false;

    const domWildcard = isWildcard(p.dayOfMonth);
    const monthWildcard = isWildcard(p.month);
    const dowWildcard = isWildcard(p.dayOfWeek);

    if (domWildcard && monthWildcard && dowWildcard) return true;
    if (domWildcard && monthWildcard && !dowWildcard) return true;
    if (!domWildcard && monthWildcard && dowWildcard) return true;
    if (!domWildcard && !monthWildcard && dowWildcard) return true;
    return false;
}

// ----------------------------------------------------------------------
// 卡片图标 kind（UI 侧）
// ----------------------------------------------------------------------

/**
 * 用于卡片图标的调度语义归类。
 *
 * 与 `ScheduleKind` 的区别：多一个 `custom` 分支 —— 手改 croner.json 写入
 * 的、无法按标准周期归类的 cron pattern 落到 `custom`（UI 用通用时钟图标）。
 *
 * 以及 `cron_string` —— 我们从字符串无法归类（需要解析 cron 表达式），
 * 一律归到 `custom`。
 */
export type ScheduleIconKind =
    | 'interval'
    | 'once'
    | 'daily'
    | 'weekly'
    | 'monthly'
    | 'yearly'
    | 'custom';

/**
 * 把 schedule 归类到 UI 图标 kind。
 *
 * 与 `describeSchedule` / `isExpressibleSchedule` 的判定流程保持一致：
 *   - once         → once
 *   - cron_string  → custom
 *   - 每 N 小时     → interval
 *   - 其余按 dom / month / dow 通配语法归类
 *   - 无法归类      → custom
 *
 * **必须处理 `cron_string`**：曾因未处理此 kind 直接访问 `schedule.pattern`
 * 读到 `undefined` → 在 `CronerCard.svelte` 的 `$derived` 里抛
 * `Cannot read properties of undefined (reading 'hour')`、使整个设置页
 * 无法渲染（本次修复针对的实际报错）。
 */
export function scheduleIconKind(schedule: CronerSchedule): ScheduleIconKind {
    if (schedule.kind === 'once') return 'once';
    // `cron_string` —— 无法从字符串反推语义，归到 custom。
    if (schedule.kind !== 'cron') return 'custom';

    if (detectInterval(schedule) !== null) return 'interval';

    const p = schedule.pattern;
    const hour = singleValue(p.hour);
    const minute = singleValue(p.minute);
    if (hour === null || minute === null) return 'custom';

    const domWildcard = isWildcard(p.dayOfMonth);
    const monthWildcard = isWildcard(p.month);
    const dowWildcard = isWildcard(p.dayOfWeek);

    if (domWildcard && monthWildcard && dowWildcard) return 'daily';
    if (domWildcard && monthWildcard && !dowWildcard) return 'weekly';
    if (!domWildcard && monthWildcard && dowWildcard) return 'monthly';
    if (!domWildcard && !monthWildcard && dowWildcard) return 'yearly';
    return 'custom';
}
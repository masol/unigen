// packages/main/src/libs/croner/parse.ts
//
// cron 字符串 → 结构化 `CronerCronPattern` 的解析。
//
// 背景 & 为什么需要：
//   - `CronerSchedule` 里有 `cron_string` 形态（原始 cron 表达式），它
//     可以被 croner 直接执行（`Cron.validate` 通过），但它**不携带结构化
//     信息**；
//   - 客户端的编辑对话框（`CronerEditDialog.svelte`）通过
//     `scheduleToFormData` 把 schedule 还原成表单数据。`cron_string` 的
//     内容无法被还原（`isExpressibleSchedule` 恒 false），UI 因此弹出
//     「无法在本表单完整展示 / 保存后覆盖原调度」的警告。
//   - 由 LLM 工具（`set_croner`）创建的定时任务，如果 cron 字符串是
//     `CronerCronPattern` 可表达的形态（`*` / 逗号列表 / 步长 / 范围），
//     我们完全可以在服务端把它转成 `kind: 'cron'` 的结构化 pattern，
//     让 UI 正常读取、编辑，不弹警告。
//   - 但若 cron 字符串包含 `CronerCronPattern` **本身表达不了**的语义
//     （`L` / `W` / `#` / `?`、月份或星期名称、无法在字段范围内展开的
//     `year` step/range、`a/n` 非标准扩展），此时保持 `cron_string`
//     （宁可走 lossy 警告，也不能丢失高层语义）。
//
// 为什么需要"展开" step / range：
//   - `CronerCronPattern` 的字段类型是 `'*' | number[]` —— **没有 step 类型**；
//   - croner `*/2` 的语义是「从字段 min 到 max 步长 2」—— 展开为显式
//     数组只是把这一语义"展开成等价的枚举列表"，执行行为完全一致；
//   - 展开后，UI 的 `detectInterval` 就能识别「`*/2` 在 hour 字段」=
//     每 2 小时 → 走 interval 表单分支，可以完整编辑。
//
// 支持范围（与 `cronerCronPatternSchema` 严格对齐）：
//   - 段数：5 / 6 / 7 段式（croner 官方语义）
//   - 字段形态：
//       · `*` — 通配
//       · 逗号分隔的非负整数列表 — `1`, `1,2,3`, `0,5,10`
//       · `*/n` — 从字段 min 到 max 步长 n（展开为数组）
//       · `a-b` — 从 a 到 b（步长 1，展开为数组）
//       · `a-b/n` — 从 a 到 b 步长 n（展开为数组）
//       · step / range 展开**需要字段范围**；`year` 字段没有可靠的区间语义
//         （croner 对任意年 / 步长年的处理与"确定数值"不同），因此 `year`
//         只支持 `*` 和纯数字列表 —— 其 step / range 会整体退回 `cron_string`。
//   - 不支持（整体退回 `cron_string`）：
//       · 混合形式（step/range 与纯数字混写：`0,15,30-45`）
//       · `a/n`（croner 特有扩展）
//       · `L` / `W` / `#` / `?`
//       · 月份或星期名称（`MON`、`JAN` 等）
//
// 一旦某字段不能解析，**整个字符串**都不会转 —— 保证「要么全结构化、
// 要么全 cron_string」，不出现半结构化导致语义歧义的情况。

import type {
    CronerCronField,
    CronerCronPattern,
    CronerSchedule,
} from '$types/shared/api/croner.js';

/**
 * 展开 `[start, end]` 闭区间（含两端）为步长 `step` 的等差数组。
 *
 * 返回值**天然有序、无重复**（除非 `step=0` 会死循环，但调用方已拒绝）。
 */
function expandStepRange(start: number, end: number, step: number): number[] {
    const out: number[] = [];
    for (let v = start; v <= end; v += step) out.push(v);
    return out;
}

/**
 * 尝试把单个 cron 字段解析成 `CronerCronField`。
 *
 * 支持的语法：
 *   - `"*"` → `'*'`
 *   - `"1,2,3"` → `[1, 2, 3]`（纯数字列表）
 *   - `"*\/n"` → 展开为 `[min, min+n, min+2n, ...]`（直到 max）
 *   - `"a-b"` → 展开为 `[a, a+1, ..., b]`
 *   - `"a-b/n"` → 展开为 `[a, a+n, ..., <=b]`
 *   - 其它形态 → `null`
 *
 * **`min` / `max` 的作用**：
 *   - 展开类语法（`*\/n` / `a - b` / `a - b / n`）必须知道字段值域才能展开 ——
 *     同一个字面 `*\/2` 在 hour 里是从 0 到 22 步长 2，在 month 里是从 1
    * 到 11 步长 2，在 dayOfMonth 里是从 1 到 31 步长 2，语义完全不同；
 * - `year` 没有可靠的 min / max（croner 对"任意年"和"步长年"的处理没有明确
    * 的官方区间），传 `(null, null)` 表示「只支持 `*` 与纯数字列表」——
 * 遇到 step / range 就返回 null；
 *   - 纯数字列表 ** 不 ** 受 min / max 约束（schema 层只检查非负整数，具体合法性
    * 交给`Cron.validate` 兜底）—— 这里的 min / max 只用于展开。
 */
function parseCronField(
    raw: string,
    min: number | null,
    max: number | null,
): CronerCronField | null {
    const v = raw.trim();
    if (!v) return null;
    if (v === '*') return '*';

    // 1) 纯数字列表：严格匹配「逗号分隔的非负整数」。
    if (/^\d+(,\d+)*$/.test(v)) {
        const nums = v.split(',').map((s) => Number(s));
        // 双保险：防止极端数字（例如超过 Number.MAX_SAFE_INTEGER）溢出成
        // 非整数 / Infinity —— 这类值不该被当作合法值列表。
        if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
        return nums;
    }

    // 2) 展开类语法需要字段范围；无范围（year）就直接退回。
    if (min === null || max === null) return null;

    // 3) `*/n`：从字段 min 到 max 步长 n。
    const mStarStep = /^\*\/(\d+)$/.exec(v);
    if (mStarStep) {
        const step = Number(mStarStep[1]);
        if (!Number.isInteger(step) || step <= 0) return null;
        return expandStepRange(min, max, step);
    }

    // 4) `a-b/n`：从 a 到 b 步长 n（必须整体落在 [min, max] 内）。
    //    先于 5) 匹配，因为 `1-5/2` 会被「a-b」的正则因末尾 `/2` 拒掉，
    //    但保持显式顺序更清晰。
    const mRangeStep = /^(\d+)-(\d+)\/(\d+)$/.exec(v);
    if (mRangeStep) {
        const start = Number(mRangeStep[1]);
        const end = Number(mRangeStep[2]);
        const step = Number(mRangeStep[3]);
        if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
        if (start < min || end > max || start > end) return null;
        if (!Number.isInteger(step) || step <= 0) return null;
        return expandStepRange(start, end, step);
    }

    // 5) `a-b`：从 a 到 b（步长 1）。
    const mRange = /^(\d+)-(\d+)$/.exec(v);
    if (mRange) {
        const start = Number(mRange[1]);
        const end = Number(mRange[2]);
        if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
        if (start < min || end > max || start > end) return null;
        return expandStepRange(start, end, 1);
    }

    return null;
}

/**
 * 尝试把 croner 支持的 5 / 6 / 7 段式 cron 表达式解析成结构化 pattern。
 *
 * 段位映射（与 croner 官方语义对齐）：
 *   - 5 段式：`分 时 日 月 周`（隐含 `second = [0]`、`year = undefined`）
 *   - 6 段式：`秒 分 时 日 月 周`
 *   - 7 段式：`秒 分 时 日 月 周 年`
 *
 * 任意字段不能解析（含 L / W / # / 命名月 / 命名周等）→ 返回 `null`；
 * 由调用方退回到 `cron_string` 形态。
 *
 * 说明：不做字段值的语义范围校验（例如 minute=99）—— 那是
 * `Cron.validate` 的职责，由 `CronerManager` 侧统一做。
 * 但展开类语法（`*\/n` / `a - b` / `a - b / n`）**依赖**字段值域 —— 若 a/b 超出
 * 字段范围（例如 minute 里 `50 - 70`），就会被拒绝（返回 null），因为
 * 盲展开会产生越界数组、croner 也会拒绝。
 */
export function tryParseCronString(cron: string): CronerCronPattern | null {
    const parts = cron.trim().split(/\s+/);
    if (parts.length < 5 || parts.length > 7) return null;

    let secRaw: string;
    let minRaw: string;
    let hrRaw: string;
    let domRaw: string;
    let monRaw: string;
    let dowRaw: string;
    let yrRaw: string | undefined;

    if (parts.length === 5) {
        // 5 段式：无秒、无年 —— 秒默认为 `[0]`（等价于「秒=0」，
        // 与 croner 对 5 段式的默认语义一致）。
        secRaw = '0';
        [minRaw, hrRaw, domRaw, monRaw, dowRaw] = parts as [
            string,
            string,
            string,
            string,
            string,
        ];
        yrRaw = undefined;
    } else if (parts.length === 6) {
        [secRaw, minRaw, hrRaw, domRaw, monRaw, dowRaw] = parts as [
            string,
            string,
            string,
            string,
            string,
            string,
        ];
        yrRaw = undefined;
    } else {
        [secRaw, minRaw, hrRaw, domRaw, monRaw, dowRaw, yrRaw] = parts as [
            string,
            string,
            string,
            string,
            string,
            string,
            string,
        ];
    }

    // 各字段范围（用于 step / range 展开）：
    //   - second/minute: 0-59
    //   - hour:          0-23
    //   - dayOfMonth:    1-31
    //   - month:         1-12
    //   - dayOfWeek:     0-7（croner 里 7 与 0 都表示 Sunday；展开到 7 是
    //                    安全的：`*/2` 从 0 到 7 步长 2 得到 [0,2,4,6]，
    //                    `1-7/2` 得到 [1,3,5,7] 覆盖 7 的 Sunday 语义，
    //                    UI 侧 `normalizeWeekday` 会把 7 归一化为 0）
    //   - year:          无可靠范围（null/null 表示不支持展开）
    const sec = parseCronField(secRaw, 0, 59);
    const minField = parseCronField(minRaw, 0, 59);
    const hr = parseCronField(hrRaw, 0, 23);
    const dom = parseCronField(domRaw, 1, 31);
    const mon = parseCronField(monRaw, 1, 12);
    const dow = parseCronField(dowRaw, 0, 7);

    if (!sec || !minField || !hr || !dom || !mon || !dow) return null;

    let year: CronerCronField | undefined;
    if (yrRaw !== undefined) {
        // year 传入 null/null —— 只支持 `*` 与纯数字列表；
        // step / range 会返回 null，由外层退回 cron_string。
        const parsed = parseCronField(yrRaw, null, null);
        if (!parsed) return null;
        year = parsed;
    }

    return {
        second: sec,
        minute: minField,
        hour: hr,
        dayOfMonth: dom,
        month: mon,
        dayOfWeek: dow,
        year,
    };
}

/**
 * 尝试把 cron 字符串包装成 `CronerSchedule`：
 *
 *   - 能结构化成 `CronerCronPattern` → `kind: 'cron'`（写入后可被
 *     设置页 UI 完整读取和编辑，不弹「无法在本表单完整展示」警告）
 *   - 不能结构化（含 L / W / # / 命名月周 / year step 等）→ 保持
 *     `kind: 'cron_string'`（可被执行，但 UI 编辑仍会显示 lossy 警告 ——
 *     这是 `CronerCronPattern` 有意的表达力限制，不是本次修复的漏网）
 */
export function tryBuildCronSchedule(cron: string): CronerSchedule {
    const pattern = tryParseCronString(cron);
    if (pattern) {
        return { kind: 'cron', pattern };
    }
    return { kind: 'cron_string', cron };
}
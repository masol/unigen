<!-- packages/renderer/src/route/page/settings/croner/CronerEditDialog.svelte -->
<!--
  「新建 / 编辑定时任务」编辑窗口 —— 走 `dialogStore.safeShow` 范式。

  与上一版的差异：
    - 全部改为 Tailwind CSS 4（无 `<style>` block），与原文件一致；
    - 「时间」改用工程内置的 `<TimePicker>`（HH:mm，minuteStep=1）；
    - 「执行日期 + 时间」（单次）与两个「有效期」已改用工程内置
      `<DatePicker>`（前者 showTime 合并日期+时刻）；
    - 「重复」新增 `interval`（每 N 小时）——档位见
      `INTERVAL_HOURS_ALLOWED`；
    - 「是否启用」不在对话框内设置 —— 卡片列表上的快捷按钮管该字段；
      `enabled` 由 `entry?.enabled ?? true` 派生（编辑沿用原值，新建默认 true）。
    - 三级联动（「重复 / 时间或间隔 / 有效期」）收为一行：`flex flex-wrap`
      —— 窄屏时自动折行。
    - 其余（props 契约、store 调用、删除二次确认、isLossyEdit 警告、文案、
      AgentDirPicker、Tabler 图标）保持原样。

  注意（依赖前提）：
    - 需要 `npx shadcn-svelte@latest add .../time-picker.json` 与
      `.../date-picker.json` 已安装到 `$lib/components/ui/{time-picker,date-picker}`。
-->

<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { DatePicker } from "$lib/components/ui/date-picker";
  import { TimePicker } from "$lib/components/ui/time-picker";
  import { pickProjectDirectory } from "$lib/store/croner/cronerApi";
  import {
    combineDateTime,
    defaultScheduleFormData,
    formatDate,
    formDataToSchedule,
    INTERVAL_HOURS_ALLOWED,
    isExpressibleSchedule,
    MONTH_LABEL,
    scheduleToFormData,
    WEEKDAY_LABEL,
    type ScheduleFormData,
  } from "$lib/store/croner/cronerSchedule";
  import { cronerStore } from "$lib/store/croner/cronerStore.svelte";
  import type { DialogComponentProps } from "$lib/types/dialog";
  import type { CronerEntry, CronerEntryInput } from "@app/main/types";
  import {
    IconAlertTriangle,
    IconLoader2,
    IconTrash,
  } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";
  import AgentDirPicker from "../_shared/AgentDirPicker.svelte";
  import type { CronerEditResult } from "./cronerTypes";

  type Props = {
    /** 传入时为「编辑已有条目」，为空时为「新建」。 */
    entry?: CronerEntry | null;
    /**
     * 由 DialogHost 注入，负责关闭对话框并把 payload 交回 safeShow。
     * 声明为可选：safeShow(Component, props) 推断的 P 不含 onClose，
     * 若声明为必需会导致 P 无法赋值给 Props。
     */
    onClose?: (result: CronerEditResult) => void;
    /** 由 DialogHost 注入，处理 Esc / 遮罩 / 「取消」按钮等取消路径。 */
    onCancel?: (reason: unknown) => void;
  } & DialogComponentProps<CronerEditResult>;

  let { entry = null, onClose, onCancel }: Props = $props();

  /** 编辑模式由 entry 是否存在决定，无需额外 mode 字段。 */
  const isEdit = $derived(entry !== null && entry !== undefined);

  /**
   * `enabled` 不进对话框 —— 会话内以 `entry?.enabled ?? true` 只读派生：
   * - 编辑已有条目：沿用既有值（卡片上切换）；
   * - 新建：默认启用。
   * 仅用它决定校验分支：禁用状态下允许跳过「目标项目必填」。
   */
  const enabled = $derived(entry?.enabled ?? true);

  /**
   * 当 entry 的 schedule 无法被本 UI 完整表达（用户手改过 croner.json 写入
   * 了 "hour: [1,5,9]" 这类非本表单可还原的 pattern）时给出提示：
   * 打开对话框后当前表单值会回退到默认，保存将覆盖原调度。
   */
  const isLossyEdit = $derived(
    isEdit && !isExpressibleSchedule(entry!.schedule),
  );

  // ── 表单初始值（对话框挂载期间 props 不变） ──
  let name = $state(entry?.name ?? "");
  let message = $state(entry?.message ?? "");
  let agentDir = $state(entry?.agentDir ?? "");
  let startAtDate = $state(
    entry && entry.startAt !== undefined
      ? formatDate(new Date(entry.startAt))
      : "",
  );
  let stopAtDate = $state(
    entry && entry.stopAt !== undefined
      ? formatDate(new Date(entry.stopAt))
      : "",
  );
  let scheduleForm = $state<ScheduleFormData>(
    entry ? scheduleToFormData(entry.schedule) : defaultScheduleFormData(),
  );

  // ── 交互状态 ──
  type FormErrors = {
    message?: string;
    agentDir?: string;
    schedule?: string;
    startAt?: string;
  };
  let errors = $state<FormErrors>({});
  let submitting = $state(false);
  let confirmDelete = $state(false);

  // ── 派生 ──
  /** 是否为单次。 */
  const isOnce = $derived(scheduleForm.kind === "once");
  /** 是否为「每 N 小时」。 */
  const isInterval = $derived(scheduleForm.kind === "interval");
  /** 是否为周期性（含 interval）—— 用于控制「有效期」列显隐。 */
  const isPeriodic = $derived(!isOnce);

  /** HH:mm 字符串（受控地喂给 `<TimePicker>`，与 scheduleForm.hour/minute 同步）。 */
  function pad2(n: number): string {
    return String(n).padStart(2, "0");
  }
  const timeString = $derived(
    `${pad2(scheduleForm.hour)}:${pad2(scheduleForm.minute)}`,
  );

  /**
   * 单次的 datetime 字符串（`YYYY-MM-DDTHH:mm`）——`<DatePicker showTime>` 期望
   * 的受控值形态。由 `scheduleForm.date/hour/minute` 拼出。
   */
  const onceDateTime = $derived(
    scheduleForm.date
      ? `${scheduleForm.date}T${pad2(scheduleForm.hour)}:${pad2(scheduleForm.minute)}`
      : undefined,
  );

  /** 通用：把 DatePicker 的 `onValueChange` 回调值统一为 `YYYY-MM-DD`。 */
  function coerceDateStr(v: unknown): string {
    if (!v) return "";
    if (typeof v === "string") {
      const m = /^(\d{4}-\d{2}-\d{2})/.exec(v);
      return m ? m[1] : "";
    }
    if (v instanceof Date) {
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(
        v.getDate(),
      ).padStart(2, "0")}`;
    }
    return "";
  }

  /** 通用：把 DatePicker(showTime) 的 `onValueChange` 回调值统一为内部状态。 */
  function onOnceDateTimeChange(v: unknown): void {
    let s = "";
    if (typeof v === "string") s = v;
    else if (v instanceof Date) {
      s = `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(
        v.getDate(),
      ).padStart(2, "0")}T${pad2(v.getHours())}:${pad2(v.getMinutes())}`;
    }
    if (!s) return;
    const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}))?/.exec(s);
    if (!m) return;
    scheduleForm.date = m[1];
    if (m[2] !== undefined) scheduleForm.hour = Number(m[2]);
    if (m[3] !== undefined) scheduleForm.minute = Number(m[3]);
  }

  function setTime(value: string) {
    const m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(value);
    if (!m) return;
    scheduleForm.hour = Math.max(0, Math.min(23, Number(m[1])));
    scheduleForm.minute = Math.max(0, Math.min(59, Number(m[2])));
  }

  function toggleInArray(key: "weekdays" | "days" | "months", value: number) {
    const arr = scheduleForm[key];
    if (arr.includes(value)) {
      scheduleForm[key] = arr.filter((v) => v !== value);
    } else {
      scheduleForm[key] = [...arr, value].sort((a, b) => a - b);
    }
  }

  // ── 日期 <-> 时间戳 ──
  /** `YYYY-MM-DD` → 本地时区当天 00:00 的 epoch ms。 */
  function dateToStartTs(date: string): number | undefined {
    const ts = combineDateTime(date, 0, 0);
    return ts ?? undefined;
  }

  /** `YYYY-MM-DD` → 本地时区当天 23:59:59.999 的 epoch ms。 */
  function dateToEndTs(date: string): number | undefined {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
    const [y, m, d] = date.split("-").map((s) => Number(s));
    const dt = new Date(y, m - 1, d, 23, 59, 59, 999);
    if (Number.isNaN(dt.getTime())) return undefined;
    return dt.getTime();
  }

  // ── 校验 ──
  function validate(): boolean {
    const errs: FormErrors = {};

    if (message.trim() === "") {
      errs.message = "提示词不能为空";
    }

    if (enabled && agentDir.trim() === "") {
      errs.agentDir = "启用状态下必须先选择目标项目";
    }

    if (!formDataToSchedule(scheduleForm)) {
      errs.schedule = "调度设置有误，请检查时间 / 星期 / 日期 / 月份";
    }

    if (startAtDate && stopAtDate) {
      const start = dateToStartTs(startAtDate);
      const stop = dateToEndTs(stopAtDate);
      if (start !== undefined && stop !== undefined && start > stop) {
        errs.startAt = "开始日期不能晚于结束日期";
      }
    }

    errors = errs;
    return Object.keys(errs).length === 0;
  }

  // ── 提交（IO in-dialog） ──
  async function submit() {
    if (submitting) return;
    if (!validate()) return;

    const schedule = formDataToSchedule(scheduleForm);
    if (!schedule) return;

    submitting = true;
    try {
      const payload: CronerEntryInput = {
        name: name.trim() || undefined,
        enabled,
        schedule,
        agentDir: agentDir.trim(),
        message: message.trim(),
        startAt: startAtDate ? dateToStartTs(startAtDate) : undefined,
        stopAt: stopAtDate ? dateToEndTs(stopAtDate) : undefined,
      };

      let result: CronerEntry | null;
      if (isEdit && entry) {
        result = await cronerStore.update({ ...payload, id: entry.id });
        if (!result) {
          // 条目不存在（很可能被别的窗口删了）：提示、让用户决定是否关闭。
          toast.error("定时任务已不存在（可能被其他窗口删除），请关闭对话框");
          return;
        }
        toast.success("定时任务已更新");
      } else {
        result = await cronerStore.create(payload);
        toast.success("定时任务已创建");
      }

      // 成功 → 关闭对话框并交回结果
      onClose?.({ action: "save", entry: result });
    } catch (err) {
      // 失败 → 保留对话框 / 保留用户输入
      toast.error(
        `${isEdit ? "更新" : "创建"}失败：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      submitting = false;
    }
  }

  // ── 删除（inline 二次确认） ──
  async function performDelete() {
    if (submitting || !entry) return;
    submitting = true;
    try {
      const ok = await cronerStore.remove(entry.id);
      if (ok) {
        toast.success("定时任务已删除");
      } else {
        // 幂等返回 false：条目可能已不存在。仍视作"目标达成"，关闭对话框。
        toast.success("定时任务已不存在，已关闭");
      }
      onClose?.({ action: "delete", id: entry.id });
    } catch (err) {
      toast.error(
        `删除失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      submitting = false;
    }
  }

  // ── 「选择项目…」（直接复用 system.selectDirectory 的薄封装） ──
  async function pickProjectInline() {
    try {
      const dir = await pickProjectDirectory();
      if (dir) agentDir = dir;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "选择目标项目失败");
    }
  }

  function handleCancel() {
    if (submitting) return;
    onCancel?.(undefined);
  }
</script>

<div class="space-y-5 p-6">
  <!-- 标题 -->
  <div class="space-y-1">
    <h2 class="text-lg font-medium">
      {isEdit ? "编辑定时任务" : "新建定时任务"}
    </h2>
    <p class="text-xs text-muted-foreground">
      {isEdit
        ? "修改调度、消息或有效期。"
        : "配置一条定时任务，按节奏自动向目标项目投递消息。"}
    </p>
  </div>

  {#if isLossyEdit}
    <div
      class="flex items-start gap-2 rounded-xl border border-amber-600/40 bg-amber-50 px-3 py-2 text-xs text-amber-600"
      role="alert"
    >
      <IconAlertTriangle size={16} stroke={1.5} class="mt-0.5 shrink-0" />
      <p>
        该调度由自定义 cron
        表达式生成，无法在本表单完整展示。保存后将覆盖原调度。
      </p>
    </div>
  {/if}

  <!-- 任务名称 -->
  <div class="space-y-1.5">
    <label for="croner-name" class="block text-sm font-medium text-foreground">
      任务名称
    </label>
    <input
      id="croner-name"
      type="text"
      bind:value={name}
      placeholder="例如：每日早报（可选）"
      class="h-9 w-full rounded-xl border border-input bg-background px-3 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0"
    />
  </div>

  <!-- 提示词 -->
  <div class="space-y-1.5">
    <label
      for="croner-message"
      class="block text-sm font-medium text-foreground"
    >
      提示词 <span class="text-destructive">*</span>
    </label>
    <textarea
      id="croner-message"
      bind:value={message}
      rows={4}
      placeholder="描述任务目标、数据来源、输出要求…"
      class="min-h-24 w-full resize-y rounded-xl border border-input bg-background px-3 py-2 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0"
    ></textarea>
    {#if errors.message}
      <p class="text-xs text-destructive" role="alert">
        {errors.message}
      </p>
    {/if}
  </div>

  <!-- 目标项目 -->
  <div class="space-y-1.5">
    <span class="block text-sm font-medium text-foreground">目标项目</span>
    <AgentDirPicker
      value={agentDir}
      onCommit={(v) => (agentDir = v)}
      onPickProject={() => {
        void pickProjectInline();
      }}
    />
    <p class="text-xs text-muted-foreground">
      任务将在该项目目录下执行；与其他任务选择相同项目是允许的。
    </p>
    {#if errors.agentDir}
      <p class="text-xs text-destructive" role="alert">
        {errors.agentDir}
      </p>
    {/if}
  </div>

  <!-- 三段式：重复 / 时间或间隔 / 有效期 -->
  <div class="space-y-3">
    <div class="flex flex-wrap items-end gap-3">
      <!-- ① 重复 -->
      <div class="min-w-35 flex-1 space-y-1.5">
        <label
          for="croner-repeat"
          class="block text-sm font-medium text-foreground"
        >
          重复
        </label>
        <select
          id="croner-repeat"
          bind:value={scheduleForm.kind}
          class="h-9 w-full rounded-xl border border-input bg-background px-3 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0"
        >
          <option value="once">单次</option>
          <option value="daily">每天</option>
          <option value="weekly">每周</option>
          <option value="monthly">每月</option>
          <option value="yearly">每年</option>
          <option value="interval">每 N 小时</option>
        </select>
      </div>

      <!-- ② 时间 / 间隔 / 单次的日期+时刻 -->
      {#if isOnce}
        <div class="min-w-50 flex-1 space-y-1.5">
          <span class="block text-sm font-medium text-foreground">
            执行时间
          </span>
          <DatePicker
            value={onceDateTime}
            onValueChange={onOnceDateTimeChange}
            showTime
            use24Hour
            minuteStep={1}
            placeholder="选择执行时间"
            class="w-full"
          />
        </div>
      {:else if isInterval}
        <div class="min-w-35 flex-1 space-y-1.5">
          <label
            for="croner-interval"
            class="block text-sm font-medium text-foreground"
          >
            间隔
          </label>
          <select
            id="croner-interval"
            value={scheduleForm.intervalHours}
            onchange={(e) => {
              scheduleForm.intervalHours = Number(e.currentTarget.value);
            }}
            class="h-9 w-full rounded-xl border border-input bg-background px-3 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0"
          >
            {#each INTERVAL_HOURS_ALLOWED as n (n)}
              <option value={n}>{n === 1 ? "每小时" : `每 ${n} 小时`}</option>
            {/each}
          </select>
        </div>
      {:else}
        <div class="min-w-35 flex-1 space-y-1.5">
          <span class="block text-sm font-medium text-foreground">时间</span>
          <TimePicker
            value={timeString}
            onValueChange={setTime}
            use24Hour
            format="HH:mm"
            minuteStep={1}
            class="w-full"
          />
        </div>
      {/if}

      <!-- ③ 有效期（仅周期性） -->
      {#if isPeriodic}
        <div class="min-w-50 flex-1 space-y-1.5">
          <span class="block text-sm font-medium text-foreground">
            有效期
          </span>
          <div class="flex items-center gap-2">
            <DatePicker
              value={startAtDate}
              onValueChange={(v) => (startAtDate = coerceDateStr(v))}
              format="medium"
              placeholder="立即生效"
              class="flex-1"
            />
            <span
              class="shrink-0 text-xs text-muted-foreground"
              aria-hidden="true"
            >
              →
            </span>
            <DatePicker
              value={stopAtDate}
              onValueChange={(v) => (stopAtDate = coerceDateStr(v))}
              format="medium"
              placeholder="不过期"
              class="flex-1"
            />
          </div>
          <p class="text-xs text-muted-foreground">
            留空 = 立即生效 / 不过期。
          </p>
        </div>
      {/if}
    </div>

    <!-- ---- 二级联动：星期 / 月份 / 日期多选 ---- -->
    {#if scheduleForm.kind === "weekly"}
      <div class="space-y-1.5">
        <span class="block text-sm font-medium text-foreground">星期</span>
        <div
          class="grid grid-cols-7 gap-1"
          role="group"
          aria-label="每周的星期"
        >
          {#each [1, 2, 3, 4, 5, 6, 0] as dow (dow)}
            <button
              type="button"
              onclick={() => toggleInArray("weekdays", dow)}
              aria-pressed={scheduleForm.weekdays.includes(dow)}
              class={[
                "rounded-lg border px-1.5 py-1.5 text-xs transition-colors",
                scheduleForm.weekdays.includes(dow)
                  ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
              ]}
            >
              {WEEKDAY_LABEL[dow]}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if scheduleForm.kind === "yearly"}
      <div class="space-y-1.5">
        <span class="block text-sm font-medium text-foreground">月份</span>
        <div
          class="grid grid-cols-6 gap-1"
          role="group"
          aria-label="每年的月份"
        >
          {#each Array.from({ length: 12 }, (_, i) => i + 1) as month (month)}
            <button
              type="button"
              onclick={() => toggleInArray("months", month)}
              aria-pressed={scheduleForm.months.includes(month)}
              class={[
                "rounded-lg border px-1.5 py-1.5 text-xs transition-colors",
                scheduleForm.months.includes(month)
                  ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
              ]}
            >
              {MONTH_LABEL[month - 1]}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if scheduleForm.kind === "monthly" || scheduleForm.kind === "yearly"}
      <div class="space-y-1.5">
        <span class="block text-sm font-medium text-foreground">日期</span>
        <div
          class="grid grid-cols-7 gap-1"
          role="group"
          aria-label="每月的日期"
        >
          {#each Array.from({ length: 31 }, (_, i) => i + 1) as day (day)}
            <button
              type="button"
              onclick={() => toggleInArray("days", day)}
              aria-pressed={scheduleForm.days.includes(day)}
              class={[
                "rounded-lg border px-1.5 py-1.5 text-xs transition-colors",
                scheduleForm.days.includes(day)
                  ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
              ]}
            >
              {day}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    <!-- 单次提示：无有效期 -->
    {#if isOnce}
      <p class="text-xs text-muted-foreground">
        单次任务无需设置有效期；执行日期与时刻在“执行时间”中一并选择。
      </p>
    {/if}

    {#if errors.schedule}
      <p class="text-xs text-destructive" role="alert">
        {errors.schedule}
      </p>
    {/if}
    {#if errors.startAt}
      <p class="text-xs text-destructive" role="alert">
        {errors.startAt}
      </p>
    {/if}
  </div>

  <!-- 底部按钮 -->
  <div class="flex justify-end gap-3 pt-2">
    {#if isEdit && entry}
      {#if confirmDelete}
        <div class="mr-auto flex items-center gap-2">
          <span class="text-xs text-destructive">确认删除？</span>
          <Button
            variant="destructive"
            class="h-8 rounded-xl px-3 text-xs"
            onclick={() => void performDelete()}
            disabled={submitting}
          >
            确认
          </Button>
          <Button
            variant="outline"
            class="h-8 rounded-xl px-3 text-xs"
            onclick={() => (confirmDelete = false)}
            disabled={submitting}
          >
            取消
          </Button>
        </div>
      {:else}
        <Button
          variant="outline"
          class="mr-auto gap-2 rounded-xl"
          onclick={() => (confirmDelete = true)}
          disabled={submitting}
        >
          <IconTrash size={16} stroke={1.5} />
          删除
        </Button>
      {/if}
    {/if}

    <Button
      variant="outline"
      class="rounded-xl"
      onclick={handleCancel}
      disabled={submitting}
    >
      取消
    </Button>

    <Button
      class="gap-2 rounded-xl"
      onclick={() => void submit()}
      disabled={submitting}
    >
      {#if submitting}
        <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        保存中…
      {:else}
        确定
      {/if}
    </Button>
  </div>
</div>

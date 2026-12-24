<!-- packages/renderer/src/route/page/settings/croner/CronerEditDialog.svelte -->
<!--
  「新建 / 编辑定时任务」编辑窗口 —— 走 `dialogStore.safeShow` 范式。

  本窗口职责：
    - name / message / schedule / 有效期 编辑 + 校验 + submit
    - 「目标项目」不在此处编辑 —— 用户到卡片上（CronerCard 的 AgentDirPicker）
      选。本表单在提交时：
        · 编辑：沿用 entry.agentDir（不改）
        · 新建：agentDir 传空字符串（用户之后到卡片上选）
    - 删除不在本窗口 —— 由外部（卡片侧）承担，待后续实现。

  校验策略：
    - `liveErrors` 是 $derived —— 随字段改动实时重算。表单非法时「确定」
      直接禁用（用户无需点击才发现问题）。
    - `isDirty` 记录"表单是否偏离初始值" —— 编辑时若什么都没改，「确定」
      也是禁用；新建场景视为 dirty（新内容即新变化）。
    - 两者合流为 `canSubmit`，直接驱动按钮 disabled 状态。

  启用语义：
    - 新建默认 enabled=false —— 新条目还没有 agentDir，没有目录就启用会造成
      "已启动但不会触发"的误导状态；
    - 编辑时只有已有 agentDir 才沿用原 enabled，否则强制 false。

  `cron_string`（原始 cron 表达式）处理：
    - `isExpressibleSchedule` 对 `cron_string` 恒为 false → `isLossyEdit=true`
      → 展示警告。
    - 但表单只能接管到 `defaultScheduleFormData`（`scheduleToFormData` 的回退
      分支），因此在警告里额外展示**原始 cron 字符串**，让用户知道保存后会
      丢的是什么。否则 a "保存后将覆盖原调度" 没带具体值 —— 用户无从得知
      原调度是什么，反悔时也没有恢复依据。
-->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Separator } from "$lib/components/ui/separator";
  import {
    combineDateTime,
    defaultScheduleFormData,
    formatDate,
    formDataToSchedule,
    isExpressibleSchedule,
    scheduleToFormData,
    type ScheduleFormData,
  } from "$lib/store/croner/cronerSchedule";
  import { cronerStore } from "$lib/store/croner/cronerStore.svelte";
  import type { DialogComponentProps } from "$lib/types/dialog";
  import type { CronerEntry, CronerEntryInput } from "@app/main/types";
  import { IconAlertTriangle, IconLoader2 } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";
  import type { CronerEditResult } from "./cronerTypes";
  import ScheduleEditor from "./ScheduleEditor.svelte";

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

  const isEdit = $derived(entry !== null && entry !== undefined);

  /**
   * 新建默认不启用：新条目还没有 agentDir（目标项目在卡片上选），
   * 没有目录就启用会让服务端 / UI 出现「已启动但不会触发」的误导状态。
   * 编辑时若已有目录才沿用原 enabled；无目录则强制 false。
   */
  const enabled = $derived(
    entry != null && entry.agentDir.trim() !== "" ? entry.enabled : false,
  );

  /**
   * 手改 croner.json 写入了本 UI 无法还原的 pattern（如 "hour:[1,5,9]"），
   * 或原条目就是 `cron_string`（LLM 通过工具设置的原始 cron）：
   * 保存会覆盖原调度 —— 给用户在表单上方一条明确警告。
   *
   * 注意：它只依赖创建对话框时传入的 `entry`，在对话框生命周期内是静态的，
   * 不会因用户编辑字段而反复出现 / 消失，因此不会造成布局抖动。
   */
  const isLossyEdit = $derived(
    isEdit && entry ? !isExpressibleSchedule(entry.schedule) : false,
  );

  /**
   * 若原条目是 `cron_string`（原始 cron 表达式，本 UI 无法结构化表达），
   * 将其原值暴露出来 —— 让用户在"保存将覆盖原调度"的警告下看到具体会丢什么。
   *
   * 这个字段只在 `isLossyEdit` 时为真且属于 `cron_string` 时才有值；
   * 若用户是通过手改 croner.json 引入的非常规 `cron` pattern，此处为 `null`
   * （那种情况下没有"单一字符串"可展示；建议用户改回 croner.json 自行记录）。
   */
  const rawCronString = $derived(
    entry && entry.schedule.kind === "cron_string" ? entry.schedule.cron : null,
  );

  // ── 初始快照（用于 isDirty 比较） ──
  // 对话框挂载期间 entry 不变，以下几项作为"未修改"的基准。
  const initialName = entry?.name ?? "";
  const initialMessage = entry?.message ?? "";
  const initialStartAt =
    entry && entry.startAt !== undefined
      ? formatDate(new Date(entry.startAt))
      : "";
  const initialStopAt =
    entry && entry.stopAt !== undefined
      ? formatDate(new Date(entry.stopAt))
      : "";
  const initialScheduleForm: ScheduleFormData = entry
    ? scheduleToFormData(entry.schedule)
    : defaultScheduleFormData();
  const initialScheduleJson = JSON.stringify(initialScheduleForm);

  // ── 表单状态（对话框挂载期间 props 不变） ──
  let name = $state(entry?.name ?? "");
  let message = $state(entry?.message ?? "");
  let startAtDate = $state(initialStartAt);
  let stopAtDate = $state(initialStopAt);
  let scheduleForm = $state<ScheduleFormData>(initialScheduleForm);

  // ── 交互状态 ──
  let submitting = $state(false);

  // ── 日期 <-> 时间戳 ──
  /** `YYYY-MM-DD` → 本地时区当天 00:00 的 epoch ms。 */
  function dateToStartTs(date: string): number | undefined {
    return combineDateTime(date, 0, 0) ?? undefined;
  }

  /** `YYYY-MM-DD` → 本地时区当天 23:59:59.999 的 epoch ms。 */
  function dateToEndTs(date: string): number | undefined {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
    const [y, m, d] = date.split("-").map((s) => Number(s));
    const dt = new Date(y!, m! - 1, d!, 23, 59, 59, 999);
    if (Number.isNaN(dt.getTime())) return undefined;
    return dt.getTime();
  }

  // ── 实时校验 ──
  type FormErrors = {
    message?: string;
    schedule?: string;
    startAt?: string;
  };

  const liveErrors = $derived.by((): FormErrors => {
    const errs: FormErrors = {};

    if (message.trim() === "") {
      errs.message = "提示词不能为空";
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

    return errs;
  });

  const hasErrors = $derived(Object.keys(liveErrors).length > 0);

  // ── 是否发生改动 ──
  const isDirty = $derived.by(() => {
    // 新建场景：无"旧值"概念 —— 是否可提交由 liveErrors 决定（必填为空的
    // 初始态会被它挡住）。这里一律视为 dirty，以免"按钮永远灰着"。
    if (!isEdit) return true;

    if (name.trim() !== initialName.trim()) return true;
    if (message.trim() !== initialMessage.trim()) return true;
    if (startAtDate !== initialStartAt) return true;
    if (stopAtDate !== initialStopAt) return true;
    if (JSON.stringify(scheduleForm) !== initialScheduleJson) return true;

    return false;
  });

  /** 「确定」按钮可用性：不在提交中 + 无校验错误 + 有改动。 */
  const canSubmit = $derived(!submitting && !hasErrors && isDirty);

  // ── 提交（IO in-dialog） ──
  async function submit() {
    if (!canSubmit) return;

    const schedule = formDataToSchedule(scheduleForm);
    if (!schedule) return;

    submitting = true;
    try {
      const payload: CronerEntryInput = {
        name: name.trim() || undefined,
        enabled,
        schedule,
        // 目标项目不在此表单编辑 —— 沿用既有值；新建则留空（用户到卡片上选）
        agentDir: entry?.agentDir ?? "",
        message: message.trim(),
        startAt: startAtDate ? dateToStartTs(startAtDate) : undefined,
        stopAt: stopAtDate ? dateToEndTs(stopAtDate) : undefined,
      };

      let result: CronerEntry | null;
      if (isEdit && entry) {
        result = await cronerStore.update({ ...payload, id: entry.id });
        if (!result) {
          // 条目不存在（可能被别的窗口删了）
          toast.error("定时任务已不存在（可能被其他窗口删除），请关闭对话框");
          return;
        }
      } else {
        result = await cronerStore.create(payload);
      }

      // 若用户意图启用、但服务端 `normalizeEnabled()` 将该条目降级为
      // enabled=false（例如用户把「单次」时间改成了过去、或把有效期改成
      // 已过期），必须给视觉反馈 —— 避免用户以为按下去就启用了，实则停用。
      const intentEnabled = payload.enabled;
      const downgraded = intentEnabled && !result.enabled;

      if (downgraded) {
        toast.warning(
          "当前调度在未来不会触发（单次已过期 / 有效期已过 / 无未来触发时机），任务已自动停用",
        );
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
        : "配置一条定时任务，按节奏自动向目标项目消息。"}
    </p>
  </div>

  {#if isLossyEdit}
    <div
      class="flex items-start gap-2 rounded-xl border border-amber-600/40 bg-amber-50 px-3 py-2 text-xs text-amber-600"
      role="alert"
    >
      <IconAlertTriangle size={16} stroke={1.5} class="mt-0.5 shrink-0" />
      <div class="min-w-0 space-y-1">
        <p>
          该调度由自定义 cron
          表达式生成，无法在本表单完整展示。保存后将覆盖原调度。
        </p>
        {#if rawCronString}
          <p class="break-all font-mono">原表达式：{rawCronString}</p>
        {/if}
      </div>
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

    <!--
      错误提示固定占位：始终保留一行高度，避免「输入内容 → 通过校验」时
      提示消失导致下方内容整体上移 / 闪烁。
    -->
    <div class="min-h-4 text-xs leading-4" aria-live="polite">
      {#if liveErrors.message}
        <p class="text-destructive" role="alert">
          {liveErrors.message}
        </p>
      {/if}
    </div>
  </div>

  <!-- 分区：调度设置 -->
  <Separator />

  <!-- 调度区（3 列 Grid，无文字列标题；详见 ScheduleEditor） -->
  <ScheduleEditor
    bind:value={scheduleForm}
    bind:startAt={startAtDate}
    bind:stopAt={stopAtDate}
    error={liveErrors.schedule}
    validityError={liveErrors.startAt}
  />

  <!--
    底部操作区：`border-t` 划出视觉分块；`pt-4` 给分隔线一点呼吸。
    「确定」 disabled 综合了：提交中 / 有校验错误 / 无改动。
    固定最小宽度避免「确定」↔「保存中…」切换时按钮宽度变化。
  -->
  <div class="flex justify-end gap-3 border-t border-border/50 pt-4">
    <Button
      type="button"
      variant="outline"
      class="rounded-xl"
      onclick={handleCancel}
      disabled={submitting}
    >
      取消
    </Button>

    <Button
      type="button"
      class="min-w-28 justify-center gap-2 rounded-xl"
      onclick={() => void submit()}
      disabled={!canSubmit}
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

<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/InterjectDialog.svelte -->
<!--
  插话对话框。

  设计约束：
    1) 这是纯 UI 组件，不直接访问 messageStore 的发送方法 ——
       本组件只负责「收集用户意图」，通过 onClose(draft) 把结果返回给
       dialogStore 调用方（route 层 launcher）。
    2) 触发弹窗 + 提交校验 / 反查 / toast 都在 launcher / store 完成；
       本组件不 import launcher、不 import store 的发送方法。
    3) 遵循 dialogStore.safeShow 的既有契约（参见 TextInputDialog）：
         · 点击确认 → onClose(result) 携带结果关闭
         · 点击取消 / ESC / 关闭 → onCancel() 关闭，safeShow 返回 null
       组件内部不做任何异步业务调用，避免出现「按钮 loading 但对话框
       实际已关闭」的撕裂态。
    4) 工具 / 技能选择复用 chat-input 的 PickerMenu —— 因为两者共享
       "选择与输入分离" 语义，硬造另一套控件会让用户在学习成本上吃亏。
       但本次插话所选的工具 / 技能 / 附件**独立于会话级**：只在本次
       插话中生效，不读写 messageStore.selectedTools / selectedSkills。
    5) 输入内容保持「完整一条」语义：用户输入的就是一整个片段，
       不在本地做「第一行 / 后面提醒」的拆分。
    6) 固定指令默认不选：完全空白的初始状态由 launcher 创建默认草稿时
       传 fixedCommandIds: [] 保证；本组件不能无条件清空，否则会破坏
       「未提交关闭后恢复草稿」。
    7) 标题携带 agentName（由 launcher 反查后传入）：让用户一眼看清
       "打断的是哪一个 agent"。名称直接拼在"AI"后面并以主色高亮，
       视觉上与"AI"这个泛称区隔开。
-->
<script lang="ts">
  import { messageStore } from "$lib/store/local/msg.svelte";
  import {
    INTERJECT_FIXED_COMMANDS,
    canSubmitDraft,
    type InterjectDraft,
    type InterjectFixedCommandId,
  } from "$lib/store/local/msg/interject";
  import type { DialogComponentProps } from "$lib/types/dialog";
  import { safeApi } from "$lib/utils/api";
  import {
    IconAlertTriangle,
    IconBrain,
    IconCircleCheck,
    IconFile,
    IconPaperclip,
    IconSend,
    IconSparkles,
    IconTool,
    IconTrash,
    IconX,
  } from "@tabler/icons-svelte";
  import PickerMenu from "./PickerMenu.svelte";

  type Props = DialogComponentProps<InterjectDraft> & {
    draft: InterjectDraft;
    /** 目标 agent 的展示名（可选），用于在标题中标识"打断的是哪一个"。 */
    agentName?: string;
    /** 每次本地变更都会回调一次，用于上层 store 持久化 / 跨弹恢复。 */
    onDraftChange?: (next: InterjectDraft) => void;
  };

  let { draft, agentName, onDraftChange, onClose, onCancel }: Props = $props();

  /**
   * 内部可编辑副本：
   *   - 首帧来自 props.draft（launcher 已按 store 反查过）；
   *   - 所有后续变更都会通过 onDraftChange 回写 store；
   *   - 未提交而关闭时，store 已保存最新草稿（下次打开会恢复）。
   *
   * 注意：fixedCommandIds 不在组件内强制清空。
   * 新建草稿默认不选由 launcher 创建 draft 时传 [] 保证；
   * 这里保留 draft 中已有选择，否则会破坏草稿恢复。
   */
  let local = $state<InterjectDraft>({
    ...draft,
    fixedCommandIds: [...draft.fixedCommandIds],
    tools: [...draft.tools],
    skills: [...draft.skills],
    files: [...draft.files],
  });

  let toolsOpen = $state(false);
  let skillsOpen = $state(false);

  /** 正在打开系统文件选择器：避免用户重复点击导致重复弹窗。 */
  let picking = $state(false);

  /**
   * 前端即时校验：至少快捷指令 / 要补的话 / 附件任一非空。
   * 与 messageStore.interject 内的权威校验一致（共用同一纯函数），
   * 但此处仅用于控制「确认」按钮可用性，防止明显空提交立即关闭弹窗。
   */
  let canSubmit = $derived(canSubmitDraft(local));

  async function pickFiles() {
    if (picking) return;
    picking = true;
    try {
      const picked = await safeApi().system.openFile({
        title: "选择附件文件",
        buttonLabel: "添加",
        multi: true,
      });
      if (!picked || picked.length === 0) return;
      mergeFiles(picked);
    } finally {
      picking = false;
    }
  }

  function mergeFiles(picked: string[]) {
    const next = [...local.files];
    for (const file of picked) {
      if (file && !next.includes(file)) next.push(file);
    }
    emit({ files: next });
  }

  function removeFile(path: string) {
    emit({ files: local.files.filter((f) => f !== path) });
  }

  function clearFiles() {
    emit({ files: [] });
  }

  function basename(path: string): string {
    const parts = path.split(/[\\/]/);
    return parts[parts.length - 1] || path;
  }

  function emit(next: Partial<InterjectDraft>) {
    local = { ...local, ...next };
    onDraftChange?.(local);
  }

  function toggleFixed(id: InterjectFixedCommandId) {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const set = new Set(local.fixedCommandIds);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    emit({ fixedCommandIds: Array.from(set) });
  }

  function handleCancel() {
    onCancel();
  }

  /**
   * 确认插话。
   *
   * 只做本地即时校验 + onClose(draft) 交出结果；
   * 真正的校验 / 反查 / 发送 / toast 由 launcher 转交给
   * messageStore.interject 完成 —— 遵循 dialogStore.safeShow 的
   * 「先关闭再处理」惯例（参考 TextInputDialog）。
   */
  function handleConfirm() {
    if (!canSubmit) return;
    onClose(local);
  }
</script>

<div class="flex w-full flex-col gap-4">
  <!-- Header -->
  <div class="flex items-start gap-3">
    <span
      class="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
    >
      <IconBrain size={20} stroke={1.6} />
    </span>
    <div class="min-w-0 flex-1 space-y-1">
      <!--
        标题携带 agent 名：让用户一眼确认"打断的是哪一个"。
        agentName 用主色高亮，与"AI"泛称形成视觉区隔；缺失时退化为原无名字版本。
        父容器 min-w-0 + wrap-break-word 兜底超长名场景。
      -->
      <h2 class="text-base font-medium wrap-break-word text-foreground">
        临时打断 AI{#if agentName}<span class="text-primary">
            「{agentName}」
          </span>{/if}，补一句话
      </h2>
      <p class="text-xs leading-relaxed text-muted-foreground">
        任务要跑至少 3 小时、甚至几天时，可以中途打断 AI，
        像跟人插话一样：问进度、调方向、交代临时任务，或加工具 / 技能。
        普通短任务别用，先改岗位手册。
      </p>
    </div>
  </div>

  <!-- 费用与使用时机提示 -->
  <div
    class="flex items-start gap-2 rounded-2xl border border-amber-500/25 bg-amber-500/5 p-3"
    role="note"
  >
    <IconAlertTriangle
      size={18}
      stroke={1.6}
      class="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
    />
    <div class="min-w-0 space-y-1">
      <p class="text-sm font-medium text-amber-700 dark:text-amber-300">
        长任务才用，插话有额外成本
      </p>
      <p
        class="text-xs leading-relaxed text-amber-700/80 dark:text-amber-300/80"
      >
        插话会多花钱，也会打断 AI 当前节奏。
        短任务先改岗位手册；长任务确实要问进度、调方向时再用。
      </p>
    </div>
  </div>

  <!-- 快捷指令 -->
  <div class="space-y-2">
    <div class="space-y-0.5">
      <p class="text-xs font-medium text-foreground">快捷指令（可选）</p>
      <p class="text-[11px] text-muted-foreground">
        默认都不选。需要哪条点哪条。
      </p>
    </div>
    <div class="flex flex-col gap-1.5">
      {#each INTERJECT_FIXED_COMMANDS as cmd (cmd.id)}
        {@const selected = local.fixedCommandIds.includes(cmd.id)}
        <button
          type="button"
          onclick={() => toggleFixed(cmd.id)}
          aria-pressed={selected}
          class="flex items-start gap-2 rounded-xl border px-3 py-2 text-left transition-colors {selected
            ? 'border-primary/40 bg-primary/5'
            : 'border-border/50 hover:bg-accent'}"
        >
          <span class="mt-0.5 flex size-4 shrink-0 items-center justify-center">
            {#if selected}
              <span
                class="flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground"
              >
                <IconCircleCheck size={12} stroke={2.5} />
              </span>
            {:else}
              <span
                class="size-4 rounded-full border border-muted-foreground/40"
              ></span>
            {/if}
          </span>
          <span class="min-w-0 flex-1">
            <span class="block text-xs font-medium text-foreground">
              {cmd.label}
              <span class="ml-1 font-mono text-[10px] text-muted-foreground">
                {cmd.id}
              </span>
            </span>
            <span class="mt-0.5 block text-xs text-muted-foreground">
              {cmd.description}
            </span>
          </span>
        </button>
      {/each}
    </div>
  </div>

  <!-- 要补的话 -->
  <div class="space-y-2">
    <label class="text-xs font-medium text-foreground" for="interject-body">
      要补的话
      <span class="ml-1 text-[10px] font-normal text-muted-foreground">
        （可不填）
      </span>
    </label>
    <textarea
      id="interject-body"
      value={local.content}
      oninput={(event) => emit({ content: event.currentTarget.value })}
      rows="5"
      placeholder="比如：先告诉我做到哪了；接下来先查登录，别动数据库。"
      class="max-h-52 w-full resize-y rounded-xl border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
    ></textarea>
  </div>

  <!-- 附件（本次临时，独立于会话级） -->
  <div class="space-y-2">
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onclick={pickFiles}
        disabled={picking}
        title={local.files.length > 0
          ? `已选 ${local.files.length} 个文件，点击继续添加`
          : "附加文件"}
        class="flex items-center gap-1.5 rounded-lg border border-border/50 bg-background px-2.5 py-1.5 text-xs text-foreground transition-colors hover:bg-accent active:scale-95 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <IconPaperclip size={13} stroke={1.6} />
        <span>{picking ? "打开中…" : "附加文件"}</span>
      </button>
      {#if local.files.length > 0}
        <span class="text-[11px] text-muted-foreground">
          已选 {local.files.length} 个
        </span>
        <button
          type="button"
          onclick={clearFiles}
          title="清除全部附件"
          aria-label="清除全部附件"
          class="flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
        >
          <IconTrash size={12} stroke={1.6} />
        </button>
      {/if}
    </div>
    {#if local.files.length > 0}
      <div
        class="max-h-32 overflow-y-auto rounded-xl border border-border/50 bg-muted/20 p-1"
      >
        {#each local.files as file (file)}
          <div
            title={file}
            class="group flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 transition-colors hover:bg-accent"
          >
            <IconFile
              size={12}
              stroke={1.5}
              class="shrink-0 text-muted-foreground"
            />
            <span class="min-w-0 flex-1 truncate text-xs text-foreground">
              {basename(file)}
            </span>
            <button
              type="button"
              onclick={() => removeFile(file)}
              title={`移除 ${basename(file)}`}
              aria-label={`移除 ${basename(file)}`}
              class="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-all duration-200 hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100 focus:opacity-100"
            >
              <IconX size={11} stroke={1.6} />
            </button>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <!-- 工具 / 技能：复用 chat-input 的 PickerMenu（与输入栏共享界面，不与数据打通） -->
  <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
    <div class="relative">
      <button
        type="button"
        onclick={() => (toolsOpen = !toolsOpen)}
        aria-expanded={toolsOpen}
        class="flex w-full items-center gap-2 rounded-xl border border-border/50 bg-background px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-accent"
      >
        <IconTool size={14} stroke={1.6} class="shrink-0" />
        <span class="flex-1">临时加工具</span>
        <span
          class="rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
        >
          {local.tools.length}
        </span>
      </button>
      {#if toolsOpen}
        <PickerMenu
          kind="tools"
          bind:selectedItems={local.tools}
          builtinItems={messageStore.builtinTools}
          onClose={() => (toolsOpen = false)}
          onChange={(items) => emit({ tools: items })}
        />
      {/if}
    </div>

    <div class="relative">
      <button
        type="button"
        onclick={() => (skillsOpen = !skillsOpen)}
        aria-expanded={skillsOpen}
        class="flex w-full items-center gap-2 rounded-xl border border-border/50 bg-background px-3 py-2 text-left text-xs text-foreground transition-colors hover:bg-accent"
      >
        <IconSparkles size={14} stroke={1.6} class="shrink-0" />
        <span class="flex-1">临时加技能</span>
        <span
          class="rounded-md bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
        >
          {local.skills.length}
        </span>
      </button>
      {#if skillsOpen}
        <PickerMenu
          kind="skills"
          bind:selectedItems={local.skills}
          emptyLabel="没有匹配的技能"
          onClose={() => (skillsOpen = false)}
          onChange={(items) => emit({ skills: items })}
        />
      {/if}
    </div>
  </div>

  <!-- Footer -->
  <div
    class="flex flex-col-reverse gap-2 border-t border-border/50 pt-3 sm:flex-row sm:items-center sm:justify-end"
  >
    <button
      type="button"
      onclick={handleCancel}
      class="h-9 rounded-xl border border-border/50 bg-background px-3 text-xs text-foreground transition-colors hover:bg-accent"
    >
      取消
    </button>
    <button
      type="button"
      onclick={handleConfirm}
      disabled={!canSubmit}
      title={canSubmit
        ? "确认插话"
        : "先写一句话、附加文件，或勾选一条快捷指令"}
      class="inline-flex h-9 items-center gap-1.5 rounded-xl bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <IconSend size={14} stroke={1.6} />
      确认插话
    </button>
  </div>
</div>

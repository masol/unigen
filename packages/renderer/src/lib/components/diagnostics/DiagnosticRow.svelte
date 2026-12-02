<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";
  import { RelativeTime } from "$lib/components/ui/relative-time";
  import { configStore } from "$lib/store/config.svelte";
  import type { Diagnostic } from "$lib/store/diagnostics.svelte";
  import { queryDiagnosticAction } from "$lib/utils/diagnostics/action";
  import {
    IconAlertTriangle,
    IconArrowRight,
    IconCircleX,
  } from "@tabler/icons-svelte";

  interface Props {
    item: Diagnostic;
  }

  let { item }: Props = $props();

  const COLLAPSE_LINES = 2;
  const LINE_HEIGHT_FALLBACK = 20;
  const FOLD_THRESHOLD_EPS = 1;

  let expanded = $state(false);
  let containerEl: HTMLDivElement | undefined = $state();
  let contentEl: HTMLSpanElement | undefined = $state();

  /** 完整内容高度（scrollHeight 不受折叠 max-height 影响） */
  let fullHeight = $state(0);
  /** 单行行高（px），随字体设置自适应 */
  let lineHeight = $state(LINE_HEIGHT_FALLBACK);
  /** 内容是否真的超过可折叠阈值（用于是否暴露交互语义） */
  let needsFold = $state(false);
  /** 首次测量完成前不做 max-height 约束，避免首帧闪烁 */
  let measured = $state(false);
  /**
   * 宽度缓存：用容器宽度判定是否需要重测。
   * 折叠/展开只改高度、不改宽度，因此不会造成 ResizeObserver 回环。
   */
  let lastWidth = -1;

  const collapsedHeight = $derived(lineHeight * COLLAPSE_LINES);
  const action = $derived(queryDiagnosticAction(item.id, item.message));

  const maxHeight = $derived(
    measured && needsFold
      ? `${expanded ? fullHeight : collapsedHeight}px`
      : "none",
  );

  $effect(() => {
    const container = containerEl;
    const content = contentEl;
    if (!container || !content) return;

    const measure = () => {
      const width = container.clientWidth;
      if (width === lastWidth && measured) return;
      lastWidth = width;

      const cs = getComputedStyle(content);
      const lh = parseFloat(cs.lineHeight) || LINE_HEIGHT_FALLBACK;
      lineHeight = lh;

      fullHeight = content.scrollHeight;
      needsFold = fullHeight > lh * COLLAPSE_LINES + FOLD_THRESHOLD_EPS;
      measured = true;
    };

    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  });

  function toggleExpand(): void {
    if (!needsFold) return;
    expanded = !expanded;
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggleExpand();
    }
  }

  async function runAction(evt: MouseEvent): Promise<void> {
    evt.stopPropagation();
    const act = action;
    if (!act) return;
    try {
      await act.run();
    } catch (err) {
      console.error("[diagnostics] action failed:", err);
    }
  }
</script>

<div
  class="group flex items-start gap-2 rounded-xl px-2 py-1.5 transition-all duration-200 hover:bg-muted/60"
>
  <div class="mt-0.5 shrink-0">
    {#if item.level === "error"}
      <IconCircleX size={14} stroke={1.5} class="text-red-500" />
    {:else}
      <IconAlertTriangle size={14} stroke={1.5} class="text-amber-500" />
    {/if}
  </div>

  <div bind:this={containerEl} class="relative min-w-0 flex-1">
    <!-- 消息主体：仅当内容真实溢出时才暴露 button 语义，
         否则作为普通文本可自由选中（避免"点了没反应"） -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      role={needsFold ? "button" : undefined}
      tabindex={needsFold ? 0 : undefined}
      aria-expanded={needsFold ? expanded : undefined}
      title={needsFold ? (expanded ? "点击收起" : "点击展开") : undefined}
      class={[
        "w-full text-left text-sm text-foreground wrap-break-word",
        needsFold
          ? "cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          : "",
      ]}
      onclick={needsFold ? toggleExpand : undefined}
      onkeydown={needsFold ? handleKeydown : undefined}
    >
      {@render MessageContent()}
    </div>

    <!-- 折叠态渐变遮罩：暗示"还有内容"，只有可折叠且未展开时出现 -->
    {#if needsFold && !expanded}
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-linear-to-t from-popover to-transparent"
      ></div>
    {/if}

    {#if item.detail}
      <p
        class="mt-0.5 truncate text-xs text-muted-foreground"
        title={item.detail}
      >
        {item.detail}
      </p>
    {/if}

    <div
      class="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
    >
      <span class="max-w-40 min-w-0 truncate" title={item.origin}>
        {item.origin}
      </span>
      <span class="shrink-0">·</span>
      <RelativeTime
        date={item.lastAt}
        formatStyle="narrow"
        locale={configStore.lang}
        updateInterval={1_000}
      />
      {#if item.count > 1}
        <Badge variant="outline" class="shrink-0 rounded-lg px-1 py-0 text-xs">
          ×{item.count}
        </Badge>
      {/if}
    </div>
  </div>

  {#if action}
    <button
      type="button"
      class="flex shrink-0 items-center gap-0.5 rounded-lg border border-border/50 px-1.5 py-0.5 text-xs text-muted-foreground transition-all duration-200 hover:bg-background hover:text-foreground"
      onclick={runAction}
    >
      <span>{action.label}</span>
      <IconArrowRight size={12} stroke={1.5} />
    </button>
  {/if}
</div>

{#snippet MessageContent()}
  <span
    bind:this={contentEl}
    class="block overflow-hidden transition-[max-height] duration-300 ease-out"
    style:max-height={maxHeight}
  >
    {item.message}
  </span>
{/snippet}

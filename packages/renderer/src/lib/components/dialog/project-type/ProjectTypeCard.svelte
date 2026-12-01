<!-- ╭─────────────────────────────────────────────────────────╮ -->
<!-- │ [子组件 → ProjectTypeCard.svelte]                        │ -->
<!-- │ 职责：单个项目类型的可选卡片，含图标、名称、说明与选中态    │ -->
<!-- │ 复用：项目类型网格中每一项，未来其他「选择类型」场景亦可复用 │ -->
<!-- ╰─────────────────────────────────────────────────────────╯ -->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Marquee } from "$lib/components/ui/marquee";
  import { IconCheck } from "@tabler/icons-svelte";
  import type { ProjectType } from "./types";

  type Props = {
    type: ProjectType;
    selected?: boolean;
    onSelect?: (id: string) => void;
    /** 双击/回车 → 选中并直接确认创建 */
    onConfirm?: (id: string) => void;
  };

  let { type, selected = false, onSelect, onConfirm }: Props = $props();

  // 标题悬停/聚焦滚动：仅在文本溢出时启用，避免短标题无意义地滚动。
  let isTitleHovered = $state(false);
  let isCardFocused = $state(false);
  let isTitleOverflowing = $state(false);
  let titleContentWidth = $state(0);
  let titleContainerRef: HTMLDivElement | undefined = $state();
  let titleMeasureRef: HTMLSpanElement | undefined = $state();

  const titleRevealed = $derived(
    (isTitleHovered || isCardFocused) && isTitleOverflowing,
  );
  const marqueeSpeed = $derived(
    Math.max(6, Math.min(45, (titleContentWidth + 32) / 40)),
  );

  function measureTitleOverflow() {
    const containerEl = titleContainerRef;
    const measureEl = titleMeasureRef;
    if (!containerEl || !measureEl) return;

    const contentWidth = measureEl.scrollWidth;
    titleContentWidth = contentWidth;
    isTitleOverflowing = contentWidth > containerEl.clientWidth + 1;
  }

  // 标题文本、卡片宽度（响应式网格）变化时重新测量。
  $effect(() => {
    const containerEl = titleContainerRef;
    const measureEl = titleMeasureRef;
    if (!containerEl || !measureEl) return;

    const rafId = requestAnimationFrame(() => measureTitleOverflow());

    const observer = new ResizeObserver(() => measureTitleOverflow());
    observer.observe(containerEl);
    observer.observe(measureEl);

    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  });

  function handleTitleEnter() {
    measureTitleOverflow();
    isTitleHovered = true;
  }

  function handleTitleLeave() {
    isTitleHovered = false;
  }

  function handleCardFocus() {
    isCardFocused = true;
    measureTitleOverflow();
  }

  function handleCardBlur() {
    isCardFocused = false;
  }
</script>

<button
  type="button"
  onclick={() => onSelect?.(type.id)}
  ondblclick={() => onConfirm?.(type.id)}
  onfocus={handleCardFocus}
  onblur={handleCardBlur}
  aria-pressed={selected}
  class="group relative flex h-full min-w-0 flex-col items-start gap-3 overflow-hidden rounded-2xl border p-6 text-left
           transition-all duration-200 hover:-translate-y-0.5 hover:shadow-xl
           focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
           {selected
    ? 'border-primary bg-primary/5 shadow-sm'
    : 'border-border/50 bg-card shadow-sm hover:border-border'}"
>
  {#if selected}
    <span
      class="animate-fade-in absolute right-4 top-4 flex size-6 items-center justify-center
                   rounded-lg bg-primary text-primary-foreground"
    >
      <IconCheck class="size-4" />
    </span>
  {/if}

  <span
    class="flex size-12 shrink-0 items-center justify-center rounded-xl transition-all duration-200
               {selected
      ? 'bg-primary text-primary-foreground'
      : 'bg-muted text-muted-foreground group-hover:bg-accent group-hover:text-accent-foreground'}"
  >
    <RuntimeIcon name={type.icon} size={24} />
  </span>

  <div class="w-full min-w-0 space-y-1">
    <div
      bind:this={titleContainerRef}
      role="button"
      tabindex="-1"
      class="relative w-full min-w-0 overflow-hidden"
      title={type.name}
      onmouseenter={handleTitleEnter}
      onmouseleave={handleTitleLeave}
    >
      <!-- 隐藏测量层：用于判断标题是否溢出，不参与布局。 -->
      <span
        bind:this={titleMeasureRef}
        aria-hidden="true"
        class="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap text-base font-medium"
      >
        {type.name}
      </span>

      <!-- 保留在文档流中，确保卡片高度稳定，同时作为读屏的稳定文本。 -->
      <p
        class="truncate text-base font-medium text-foreground"
        class:opacity-0={titleRevealed}
      >
        {type.name}
      </p>

      {#if titleRevealed}
        <!-- 仅视觉展示的滚动层，不参与布局，也不重复读屏。 -->
        <div aria-hidden="true" class="absolute inset-0 flex items-center">
          <Marquee
            class="w-full"
            direction="left"
            speed={marqueeSpeed}
            gap={32}
            repeat={2}
          >
            <span
              class="whitespace-nowrap text-base font-medium text-foreground"
            >
              {type.name}
            </span>
          </Marquee>
        </div>
      {/if}
    </div>

    <p
      class="line-clamp-2 min-h-10 wrap-break-word text-xs leading-relaxed text-muted-foreground"
      title={type.description}
    >
      {type.description}
    </p>
  </div>
</button>

<!-- packages/renderer/src/lib/components/leftside/session/session.group.svelte -->
<script lang="ts">
  import {
    sessionStore,
    type TimeGroup,
  } from "$lib/store/local/session.store.svelte";
  import { IconChevronRight } from "@tabler/icons-svelte";

  let { group }: { group: TimeGroup } = $props();

  // 内部读取 #collapsedGroupIds（整体数组引用）→ 任何 toggle 都会让本派生失效。
  const collapsed = $derived(sessionStore.isGroupCollapsed(group.id));

  function handleToggle() {
    sessionStore.toggleGroupCollapsed(group.id);
  }
</script>

<!-- 分组标题本身是唯一的折叠入口：
     - 点击整行切换折叠，箭头仅作为视觉提示（chevron 顺时针旋转 90° 表示展开）；
     - 默认折叠策略由 store 的 DEFAULT_COLLAPSED_GROUP_IDS 决定（week/month/older），
       组件本身不介入默认值，方便 store 侧集中调参；
     - content-visibility 与 SessionItem 一致：视口外分组标题跳过渲染；
       使用 auto 关键字让真实高度被缓存，避免估计偏差累积产生滚动跳跃。 -->
<div class="pt-2 [content-visibility:auto] [contain-intrinsic-size:auto_36px]">
  <button
    type="button"
    aria-expanded={!collapsed}
    class="flex w-full select-none items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors duration-150 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    onclick={handleToggle}
  >
    <span
      class="text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
    >
      {group.label}
    </span>
    <span class="text-[11px] tabular-nums text-muted-foreground/60">
      {group.sessions.length}
    </span>
    <IconChevronRight
      class={[
        "ml-auto size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-200",
        collapsed ? "" : "rotate-90",
      ].join(" ")}
      stroke={1.8}
    />
  </button>
</div>

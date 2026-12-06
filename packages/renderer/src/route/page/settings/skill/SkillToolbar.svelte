<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import {
    IconBox,
    IconLayoutGrid,
    IconLoader2,
    IconSearch,
    IconSparkles,
    IconUser,
    IconX,
  } from "@tabler/icons-svelte";
  import type { SkillScope } from "./skillStore.svelte";

  let {
    totalCount = 0,
    visibleCount = 0,
    /** 服务端是否已无更多数据：false 时计数只能表述为「已加载 N 个」。 */
    complete = true,
    query = $bindable(""),
    scope = "all",
    searching = false,
    onSearch,
    onScopeChange,
  }: {
    totalCount?: number;
    visibleCount?: number;
    complete?: boolean;
    query?: string;
    scope?: SkillScope;
    searching?: boolean;
    /** 显式提交（Enter）→ 立即检索，绕过防抖。 */
    onSearch?: () => void;
    onScopeChange?: (scope: SkillScope) => void;
  } = $props();

  const filtering = $derived(query.trim().length > 0 || scope !== "all");

  // 只有一个技能时「筛选来源」没有意义，隐藏筛选器避免制造无效控件。
  const showScope = $derived(totalCount > 1);

  /**
   * ToggleGroup 的 onValueChange 类型源自 ToggleGroupPrimitive.RootProps
   * （single | multiple 的联合），因此形参声明为 string | string[]。
   * 单选场景下运行时只会收到 string；取消选中时 bits-ui 传 ''，
   * 统一回落为 'all' 以避免「三个都没选中」的歧义态。
   */
  function handleScopeChange(value: string | string[]) {
    const v = Array.isArray(value) ? value[0] : value;
    onScopeChange?.(v === "builtin" || v === "user" ? v : "all");
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && query) {
      event.preventDefault();
      query = "";
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      onSearch?.();
    }
  }
</script>

<!--
  内容区工具条：计数信息 + 搜索框 + 来源筛选。
  对应规范 checklist 中「可抽取 SkillToolbar」的职责划分。
-->
<div class="space-y-3">
  <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    <span class="inline-flex items-center gap-1.5">
      <IconSparkles size={14} stroke={1.5} />
      {complete ? `共 ${totalCount} 个技能` : `已加载 ${totalCount} 个技能`}
    </span>
    {#if filtering}
      <span class="text-border">·</span>
      <span aria-live="polite">当前显示 {visibleCount} 个</span>
    {/if}
  </div>

  <div class="flex flex-col gap-3 lg:flex-row lg:items-center">
    <div class="relative min-w-0 flex-1">
      {#if searching}
        <IconLoader2
          size={16}
          stroke={1.5}
          class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 animate-spin text-muted-foreground"
        />
      {:else}
        <IconSearch
          size={16}
          stroke={1.5}
          class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
      {/if}

      <Input
        bind:value={query}
        placeholder="搜索技能名称、能力或描述…"
        class="rounded-xl pl-9 pr-10"
        aria-label="搜索技能"
        onkeydown={handleKeydown}
      />

      {#if query}
        <button
          type="button"
          class="absolute right-2.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground transition-all duration-200 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          aria-label="清除搜索内容"
          title="清除搜索内容"
          onclick={() => (query = "")}
        >
          <IconX size={14} stroke={1.5} />
        </button>
      {/if}
    </div>

    {#if showScope}
      <ToggleGroup.Root
        type="single"
        value={scope}
        onValueChange={handleScopeChange}
        class="shrink-0 self-start rounded-xl lg:self-auto"
        aria-label="按技能来源筛选"
      >
        <ToggleGroup.Item
          value="all"
          class="gap-1.5 rounded-lg px-3 text-xs"
          aria-label="全部技能"
        >
          <IconLayoutGrid size={14} stroke={1.5} />
          <span>全部</span>
        </ToggleGroup.Item>
        <ToggleGroup.Item
          value="builtin"
          class="gap-1.5 rounded-lg px-3 text-xs"
          aria-label="仅内置技能"
          title="内置：随应用提供"
        >
          <IconBox size={14} stroke={1.5} />
          <span>内置</span>
        </ToggleGroup.Item>
        <ToggleGroup.Item
          value="user"
          class="gap-1.5 rounded-lg px-3 text-xs"
          aria-label="仅我安装的技能"
          title="我的：由你安装"
        >
          <IconUser size={14} stroke={1.5} />
          <span>我的</span>
        </ToggleGroup.Item>
      </ToggleGroup.Root>
    {/if}
  </div>
</div>

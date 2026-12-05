<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import {
    IconBox,
    IconFileZip,
    IconFolderOpen,
    IconLayoutGrid,
    IconLoader2,
    IconSearch,
    IconSparkles,
    IconUser,
    IconWorld,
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
    installing = false,
    searching = false,
    onSearch,
    onInstallLocal,
    onBrowseMarket,
    onOpenDirectory,
    onScopeChange,
  }: {
    totalCount?: number;
    visibleCount?: number;
    complete?: boolean;
    query?: string;
    scope?: SkillScope;
    installing?: boolean;
    searching?: boolean;
    /** 显式提交（Enter）→ 立即检索，绕过防抖。 */
    onSearch?: () => void;
    /** 从本地 .zip 技能包安装（打开系统文件选择框）。 */
    onInstallLocal?: () => void;
    /** 浏览技能市场：当前不支持直接网络安装，仅打开市场供下载后手动本地安装。 */
    onBrowseMarket?: () => void;
    onOpenDirectory?: () => void;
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

<header class="space-y-6">
  <div
    class="flex flex-col gap-6 sm:flex-row sm:items-start sm:justify-between"
  >
    <div class="space-y-2">
      <div class="flex items-center gap-2">
        <h1 class="text-2xl font-semibold tracking-tight lg:text-3xl">技能</h1>

        <Button
          variant="ghost"
          size="icon"
          class="size-8 rounded-lg text-muted-foreground/70 transition-all duration-200 hover:text-foreground"
          aria-label="打开技能目录"
          title="打开技能目录"
          onclick={() => onOpenDirectory?.()}
        >
          <IconFolderOpen size={16} stroke={1.5} />
        </Button>
      </div>

      <p class="text-sm text-muted-foreground">
        管理做事方法，AI 遇到相关工作，会遵守这些方法
      </p>

      <div
        class="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground"
      >
        <span class="inline-flex items-center gap-1.5">
          <IconSparkles size={14} stroke={1.5} />
          {complete ? `共 ${totalCount} 个技能` : `已加载 ${totalCount} 个技能`}
        </span>
        {#if filtering}
          <span class="text-border">·</span>
          <span aria-live="polite">当前显示 {visibleCount} 个</span>
        {/if}
      </div>
    </div>

    <!--╭─────────────────────────────────────────────────────╮ -->
    <!-- │ [可抽取子组件 → SkillInstallActions.svelte]│ -->
    <!-- │职责：安装入口按钮组，区分本地 .zip 与浏览市场两条路径 │ -->
    <!-- ╰─────────────────────────────────────────────────────╯ -->
    <div class="flex flex-wrap items-center gap-2 self-start sm:self-auto">
      <Button
        class="gap-2 rounded-xl"
        disabled={installing}
        aria-busy={installing}
        title="从本地 .zip 技能包安装"
        onclick={() => onInstallLocal?.()}
      >
        {#if installing}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
          安装中
        {:else}
          <IconFileZip size={16} stroke={1.5} />
          本地安装
        {/if}
      </Button>

      <Button
        variant="outline"
        class="gap-2 rounded-xl"
        title="浏览技能市场，下载技能包后使用本地安装"
        onclick={() => onBrowseMarket?.()}
      >
        <IconWorld size={16} stroke={1.5} />
        浏览市场
      </Button>
    </div>
    <!-- ╭─── / SkillInstallActions ───╮ -->
  </div>

  {#if totalCount > 0}
    <!--╭─────────────────────────────────────────────────────╮ -->
    <!-- │ [可抽取子组件 → SkillToolbar.svelte]│ -->
    <!-- │职责：搜索输入 + 来源筛选的组合工具条                    │ -->
    <!-- ╰─────────────────────────────────────────────────────╯ -->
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
    <!-- ╭─── / SkillToolbar ───╮ -->
  {/if}
</header>

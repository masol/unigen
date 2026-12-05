<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import * as UnderlineTabs from "$lib/components/ui/underline-tabs";
  import {
    IconBox,
    IconFileZip,
    IconLayoutGrid,
    IconLoader2,
    IconUser,
  } from "@tabler/icons-svelte";
  import { debounce, getErrorMessage } from "radashi";
  import { toast } from "svelte-sonner";
  import { fade } from "svelte/transition";
  import InstalledTab from "./InstalledTab.svelte";
  import OnlineTab from "./OnlineTab.svelte";
  import SearchBar from "./SearchBar.svelte";
  import { SEARCH_DEBOUNCE_MS } from "./constants";
  import { installProjectTypeFromZip, pickProjectTypeZip } from "./service";
  import type { clientProjectType, ScopeFilter } from "./types";

  let activeTab = $state<"installed" | "online">("installed");
  let searchTerm = $state("");
  let query = $state("");
  let scope = $state<ScopeFilter>("all");
  let installLoading = $state(false);
  let refreshKey = $state(0);

  /** 由 InstalledTab 双向绑定；仅用于统计「内置 / 我的」个数决定筛选器显隐。 */
  let installed = $state<clientProjectType[]>([]);

  const builtinCount = $derived(installed.filter((t) => t.system).length);
  const userCount = $derived(installed.filter((t) => !t.system).length);

  // 仅在「本机已安装」且两种来源都存在时展示筛选；与技能页保持一致。
  const showFilters = $derived(
    activeTab === "installed" && builtinCount > 0 && userCount > 0,
  );

  // 筛选器隐藏时强制回落为 all，避免 scope 残留为单一来源导致内容意外为空。
  const effectiveScope = $derived<ScopeFilter>(showFilters ? scope : "all");

  const applySearch = debounce({ delay: SEARCH_DEBOUNCE_MS }, (v: string) => {
    query = v.trim();
  });

  const placeholder = $derived(
    activeTab === "installed"
      ? "搜索已安装的项目类型(支持拼音)…"
      : "搜索在线项目类型…",
  );

  /**
   * ToggleGroup 的 onValueChange 类型源自 ToggleGroupPrimitive.RootProps
   * (single | multiple 的联合)，运行时单选场景下只会收到 string；取消选中时
   * bits-ui 传 ''，统一回落为 'all' 以避免「三个都没选中」的歧义态。
   */
  function handleScopeChange(value: string | string[]) {
    const v = Array.isArray(value) ? value[0] : value;
    scope = v === "builtin" || v === "user" ? v : "all";
  }

  async function onInstall() {
    if (installLoading) return;
    installLoading = true;
    try {
      const zipPath = await pickProjectTypeZip();
      if (!zipPath) return;

      const result = await installProjectTypeFromZip(zipPath);
      if (result.canceled) return;

      if (result.shadowedBuiltin) {
        toast.warning(`已安装「${result.type.name}」，但覆盖了内置项目类型`, {
          description: "内置版本已暂时不可见；卸载该自定义版本后将恢复。",
        });
      } else {
        toast.success(`已安装项目类型「${result.type.name}」`);
      }

      refreshKey += 1;
      activeTab = "installed";
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      installLoading = false;
    }
  }
</script>

<div class="mx-auto flex h-full w-full max-w-6xl flex-col gap-6 p-6 md:p-8">
  <!-- 标题区 + 安装 -->
  <header class="flex items-start justify-between gap-4">
    <div class="space-y-1">
      <h1 class="text-xl font-semibold tracking-tight text-foreground">
        项目类型
      </h1>
      <p class="text-sm text-muted-foreground">管理项目类型。</p>
    </div>
    <Button
      variant="outline"
      size="sm"
      class="shrink-0 gap-1.5 rounded-lg"
      onclick={onInstall}
      disabled={installLoading}
    >
      {#if installLoading}
        <IconLoader2 class="size-4 animate-spin" />
      {:else}
        <IconFileZip class="size-4" />
      {/if}
      安装项目类型
    </Button>
  </header>

  <!-- 共用搜索 + 来源筛选 -->
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center">
    <div class="min-w-0 flex-1">
      <SearchBar
        bind:value={searchTerm}
        {placeholder}
        oninput={(v) => applySearch(v)}
      />
    </div>

    {#if showFilters}
      <ToggleGroup.Root
        type="single"
        value={scope}
        onValueChange={handleScopeChange}
        class="shrink-0 self-start rounded-xl lg:self-auto"
        aria-label="按项目类型来源筛选"
      >
        <ToggleGroup.Item
          value="all"
          class="gap-1.5 rounded-lg px-3 text-xs"
          aria-label="全部项目类型"
        >
          <IconLayoutGrid size={14} stroke={1.5} />
          <span>全部</span>
        </ToggleGroup.Item>
        <ToggleGroup.Item
          value="builtin"
          class="gap-1.5 rounded-lg px-3 text-xs"
          aria-label="仅内置项目类型"
          title="内置：随应用提供"
        >
          <IconBox size={14} stroke={1.5} />
          <span>内置</span>
        </ToggleGroup.Item>
        <ToggleGroup.Item
          value="user"
          class="gap-1.5 rounded-lg px-3 text-xs"
          aria-label="仅我的项目类型"
          title="我的：由你安装"
        >
          <IconUser size={14} stroke={1.5} />
          <span>我的</span>
        </ToggleGroup.Item>
      </ToggleGroup.Root>
    {/if}
  </div>

  <!--
    本地 / 在线：
    UnderlineTabs.Content 的内部挂载策略在自研组件里不确定，因此这里只借用
    Root / List / Trigger 的状态与交互，视图切换由我们自己的 {#if} + transition:fade
    接管——这样既保留「切走即卸载 / 切回重新加载」的原始语义，又能拿到平滑过渡。
    两个视图用 absolute inset-0 重叠，让 out / in 的 fade 交叉进行。
  -->
  <UnderlineTabs.Root
    bind:value={activeTab}
    class="flex min-h-0 flex-1 flex-col"
  >
    <UnderlineTabs.List>
      <UnderlineTabs.Trigger value="installed">
        本机已安装
      </UnderlineTabs.Trigger>
      <UnderlineTabs.Trigger value="online">在线获取</UnderlineTabs.Trigger>
    </UnderlineTabs.List>

    <div class="relative min-h-0 flex-1 pt-4">
      {#if activeTab === "installed"}
        <div class="absolute inset-0" transition:fade={{ duration: 150 }}>
          <InstalledTab
            bind:installed
            {query}
            scope={effectiveScope}
            {refreshKey}
          />
        </div>
      {:else}
        <div class="absolute inset-0" transition:fade={{ duration: 150 }}>
          <OnlineTab {query} />
        </div>
      {/if}
    </div>
  </UnderlineTabs.Root>
</div>

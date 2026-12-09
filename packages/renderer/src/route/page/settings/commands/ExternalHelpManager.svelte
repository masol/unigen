<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import * as UnderlineTabs from "$lib/components/ui/underline-tabs";
  import { commandsStore } from "$lib/store/local/commands.store.svelte";
  import { FeatureNotSupportedError } from "$lib/utils/errors";
  import {
    IconBox,
    IconFileZip,
    IconFolders,
    IconLayoutGrid,
    IconLifebuoy,
    IconLoader2,
    IconWorld,
  } from "@tabler/icons-svelte";
  import { debounce, getErrorMessage } from "radashi";
  import { toast } from "svelte-sonner";
  import SearchBar from "../_shared/SearchBar.svelte";
  import { SEARCH_DEBOUNCE_MS } from "./constants";
  import InstalledTab from "./InstalledTab.svelte";
  import OnlineTab from "./OnlineTab.svelte";
  import type { ScopeFilter } from "./types";

  let activeTab = $state<"installed" | "online">("installed");
  let searchTerm = $state("");
  let query = $state("");
  let scope = $state<ScopeFilter>("all");
  let installLoading = $state(false);
  let refreshKey = $state(0);

  /**
   * 各来源的命令数：用于决定「来源筛选器」是否出现。
   * 只要出现的来源 ≥ 2 就展示筛选；否则筛选只是冗余噪音。
   */
  const projectCount = $derived(commandsStore.filter("", "project").length);
  const globalCount = $derived(commandsStore.filter("", "global").length);
  const builtinCount = $derived(commandsStore.filter("", "builtin").length);
  const availableOriginCount = $derived(
    [projectCount, globalCount, builtinCount].filter((n) => n > 0).length,
  );

  const showFilters = $derived(
    activeTab === "installed" && availableOriginCount > 1,
  );

  // 筛选器隐藏时强制回落为 'all'，避免 scope 残留为单一来源导致内容意外为空。
  const effectiveScope = $derived<ScopeFilter>(showFilters ? scope : "all");

  const applySearch = debounce({ delay: SEARCH_DEBOUNCE_MS }, (v: string) => {
    query = v.trim();
  });

  const placeholder = $derived(
    activeTab === "installed" ? "搜索外援（支持拼音）…" : "搜索在线外援…",
  );

  /**
   * ToggleGroup 的 onValueChange 类型源自 ToggleGroupPrimitive.RootProps
   * （single | multiple 的联合），运行时单选场景下只会收到 string；取消选中时
   * bits-ui 传 ''，统一回落为 'all' 以避免「都没选中」的歧义态。
   */
  function handleScopeChange(value: string | string[]) {
    const v = Array.isArray(value) ? value[0] : value;
    scope = v === "project" || v === "global" || v === "builtin" ? v : "all";
  }

  async function onInstall() {
    if (installLoading) return;
    installLoading = true;
    try {
      const zipPath = await commandsStore.pickZip();
      if (!zipPath) return;

      await commandsStore.installFromZip(zipPath);
      toast.success("已安装外援");
      refreshKey += 1;
      activeTab = "installed";
    } catch (err) {
      if (err instanceof FeatureNotSupportedError) {
        toast.info(err.message);
      } else {
        toast.error(getErrorMessage(err));
      }
    } finally {
      installLoading = false;
    }
  }
</script>

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <!-- 固定 Header -->
  <header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
    <div class="flex items-start justify-between gap-4">
      <div class="flex min-w-0 items-center gap-4">
        <span
          class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
        >
          <IconLifebuoy size={24} stroke={1.5} />
        </span>
        <div class="min-w-0">
          <h1 class="text-2xl font-semibold tracking-tight text-foreground">
            外援
          </h1>
          <p class="mt-1 text-xs text-muted-foreground">
            外援：让其它智能体查阅当前智能体(团队)的工作，并执行特定任务（例如修正“办事流程”）。
          </p>
        </div>
      </div>

      <Button
        variant="outline"
        size="sm"
        class="shrink-0 gap-2 rounded-xl"
        onclick={onInstall}
        disabled={installLoading}
      >
        {#if installLoading}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        {:else}
          <IconFileZip size={16} stroke={1.5} />
        {/if}
        本地安装
      </Button>
    </div>
  </header>

  <!-- 可滚动 Body -->
  <div class="min-h-0 flex-1">
    <ScrollArea class="h-full">
      <div class="space-y-8 px-8 py-8 lg:px-12">
        <!--╭─────────────────────────────────────────────────────╮ -->
        <!-- │ [可抽取子组件 → FilterBar.svelte]                    │ -->
        <!-- │ 职责：搜索框 + 来源筛选（ToggleGroup）；由 Manager     │ -->
        <!-- │       注入 activeTab / showFilters / 回调。            │ -->
        <!-- ╰─────────────────────────────────────────────────────╯ -->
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
              aria-label="按外援来源筛选"
            >
              <ToggleGroup.Item
                value="all"
                class="gap-1.5 rounded-lg px-3 text-xs"
                aria-label="全部外援"
              >
                <IconLayoutGrid size={16} stroke={1.5} />
                <span>全部</span>
              </ToggleGroup.Item>
              <ToggleGroup.Item
                value="project"
                class="gap-1.5 rounded-lg px-3 text-xs"
                aria-label="仅项目外援"
                title="项目：随当前项目提供"
              >
                <IconFolders size={16} stroke={1.5} />
                <span>项目</span>
              </ToggleGroup.Item>
              <ToggleGroup.Item
                value="global"
                class="gap-1.5 rounded-lg px-3 text-xs"
                aria-label="仅全局外援"
                title="全局：应用级安装"
              >
                <IconWorld size={16} stroke={1.5} />
                <span>全局</span>
              </ToggleGroup.Item>
              <ToggleGroup.Item
                value="builtin"
                class="gap-1.5 rounded-lg px-3 text-xs"
                aria-label="仅内置外援"
                title="内置：随应用提供"
              >
                <IconBox size={16} stroke={1.5} />
                <span>内置</span>
              </ToggleGroup.Item>
            </ToggleGroup.Root>
          {/if}
        </div>
        <!-- ╭─── / FilterBar ───╮ -->

        <!--
          本机 / 在线：
          - 只借用 Root / List / Trigger 的状态与交互；
          - 视图切换使用纯 {#if}，不叠加 fade：两视图高度差异显著，
            任何单向 fade 都会引入高度瞬跳；UnderlineTabs 的底栏滑块
            本身已有过渡，视图区瞬时切换是预期行为。
        -->
        <UnderlineTabs.Root bind:value={activeTab} class="flex flex-col">
          <UnderlineTabs.List>
            <UnderlineTabs.Trigger value="installed">
              本机已安装
            </UnderlineTabs.Trigger>
            <UnderlineTabs.Trigger value="online">
              在线获取
            </UnderlineTabs.Trigger>
          </UnderlineTabs.List>

          <div class="pt-4">
            {#if activeTab === "installed"}
              <InstalledTab {query} scope={effectiveScope} {refreshKey} />
            {:else}
              <OnlineTab {query} />
            {/if}
          </div>
        </UnderlineTabs.Root>

        <div class="h-8" aria-hidden="true"></div>
      </div>
    </ScrollArea>
  </div>
</div>

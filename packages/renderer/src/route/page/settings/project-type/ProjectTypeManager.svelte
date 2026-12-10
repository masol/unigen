<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import * as UnderlineTabs from "$lib/components/ui/underline-tabs";
  import {
    IconBox,
    IconFileZip,
    IconFolders,
    IconLayoutGrid,
    IconLoader2,
    IconUser,
  } from "@tabler/icons-svelte";
  import { debounce, getErrorMessage } from "radashi";
  import { toast } from "svelte-sonner";
  import SearchBar from "../_shared/SearchBar.svelte";
  import { SEARCH_DEBOUNCE_MS } from "./constants";
  import InstalledTab from "./InstalledTab.svelte";
  import OnlineTab from "./OnlineTab.svelte";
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
      ? "搜索团队模板(支持拼音)…"
      : "搜索在线团队模板…",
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
        toast.warning(`已安装「${result.type.name}」，但覆盖了内置团队模板`, {
          description: "内置版本已暂时不可见；卸载该自定义版本后将恢复。",
        });
      } else {
        toast.success(`已安装团队模板「${result.type.name}」`);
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

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <!-- 固定 Header -->
  <header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
    <div class="flex items-start justify-between gap-4">
      <div class="flex min-w-0 items-center gap-4">
        <span
          class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
        >
          <IconFolders size={24} stroke={1.5} />
        </span>
        <div class="min-w-0">
          <h1 class="text-2xl font-semibold tracking-tight text-foreground">
            团队模板
          </h1>
          <p class="mt-1 text-xs text-muted-foreground">
            有项目？那就选个团队模板，组建AI团队：岗位、流程都是现成的，随时能调；想改、不会、拿不准，呼叫<a
              href="#/settings/commands"
              class="font-medium text-primary underline underline-offset-4 transition-colors hover:text-primary/80"
            >
              外援
            </a>搭把手。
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
              aria-label="按团队模板来源筛选"
            >
              <ToggleGroup.Item
                value="all"
                class="gap-1.5 rounded-lg px-3 text-xs"
                aria-label="全部团队模板"
              >
                <IconLayoutGrid size={16} stroke={1.5} />
                <span>全部</span>
              </ToggleGroup.Item>
              <ToggleGroup.Item
                value="builtin"
                class="gap-1.5 rounded-lg px-3 text-xs"
                aria-label="仅内置团队模板"
                title="内置：随应用提供"
              >
                <IconBox size={16} stroke={1.5} />
                <span>内置</span>
              </ToggleGroup.Item>
              <ToggleGroup.Item
                value="user"
                class="gap-1.5 rounded-lg px-3 text-xs"
                aria-label="仅我的团队模板"
                title="我的：由你安装"
              >
                <IconUser size={16} stroke={1.5} />
                <span>我的</span>
              </ToggleGroup.Item>
            </ToggleGroup.Root>
          {/if}
        </div>

        <!--
          本地 / 在线：
          只借用 Root / List / Trigger 的状态与交互。
          视图切换使用纯 {#if}，不再叠加 fade：
          - 两个视图高度差异大（本机列表 vs 在线空态），
            任何单向 fade 都会造成高度瞬跳 → 视觉闪烁；
          - UnderlineTabs 的底栏滑块本身已有过渡，视图区瞬时切换是预期行为。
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
              <InstalledTab
                bind:installed
                {query}
                scope={effectiveScope}
                {refreshKey}
              />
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

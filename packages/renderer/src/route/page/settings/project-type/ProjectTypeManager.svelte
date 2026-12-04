<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import * as UnderlineTabs from "$lib/components/ui/underline-tabs";
  import { IconFileZip, IconLoader2 } from "@tabler/icons-svelte";
  import { debounce, getErrorMessage } from "radashi";
  import { toast } from "svelte-sonner";
  import InstalledTab from "./InstalledTab.svelte";
  import OnlineTab from "./OnlineTab.svelte";
  import SearchBar from "./SearchBar.svelte";
  import { SEARCH_DEBOUNCE_MS } from "./constants";
  import { installProjectTypeFromZip, pickProjectTypeZip } from "./service";

  let activeTab = $state("installed"); // 'installed' | 'online'
  let searchTerm = $state(""); // 输入框即时值
  let query = $state(""); // 防抖后的检索值(两个 tab 共用)
  let installLoading = $state(false);
  let refreshKey = $state(0);

  const applySearch = debounce({ delay: SEARCH_DEBOUNCE_MS }, (v: string) => {
    query = v.trim();
  });

  const placeholder = $derived(
    activeTab === "installed"
      ? "搜索本机已安装的项目类型…"
      : "搜索在线项目类型…",
  );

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

  <!-- 共用搜索 -->
  <SearchBar
    bind:value={searchTerm}
    {placeholder}
    oninput={(v) => applySearch(v)}
  />

  <!-- 本地 / 在线 -->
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

    <!-- 默认切走即卸载 => 切回本地会重新加载(符合"现加载");
             如需切 tab 不重载,给两个 Content 加 forceMount 即可。 -->
    <UnderlineTabs.Content value="installed" class="min-h-0 flex-1 pt-4">
      <InstalledTab {query} {refreshKey} />
    </UnderlineTabs.Content>

    <UnderlineTabs.Content value="online" class="min-h-0 flex-1 pt-4">
      <OnlineTab {query} />
    </UnderlineTabs.Content>
  </UnderlineTabs.Root>
</div>

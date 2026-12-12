<script lang="ts">
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import { IconApps, IconPackage } from "@tabler/icons-svelte";
  import type { CodeRuntimeTab } from "./types";

  let {
    activeTab = "software",
    softwareCount = 0,
    packageCount = 0,
    onTabChange,
  }: {
    activeTab?: CodeRuntimeTab;
    softwareCount?: number;
    packageCount?: number;
    onTabChange?: (tab: CodeRuntimeTab) => void;
  } = $props();

  function handleValueChange(value: string | string[]) {
    const v = Array.isArray(value) ? value[0] : value;
    onTabChange?.(v === "packages" ? "packages" : "software");
  }
</script>

<div
  class="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground"
>
  <span class="inline-flex items-center gap-1.5">
    {#if activeTab === "software"}
      <IconApps size={14} stroke={1.5} />
      共 {softwareCount} 个软件
    {:else}
      <IconPackage size={14} stroke={1.5} />
      共 {packageCount} 个包
    {/if}
  </span>

  <ToggleGroup.Root
    type="single"
    value={activeTab}
    onValueChange={handleValueChange}
    class="shrink-0 self-start rounded-xl lg:self-auto"
    aria-label="切换软件或包"
  >
    <ToggleGroup.Item
      value="software"
      class="gap-1.5 rounded-lg px-3 text-xs"
      aria-label="查看软件"
    >
      <IconApps size={14} stroke={1.5} />
      <span>软件</span>
    </ToggleGroup.Item>
    <ToggleGroup.Item
      value="packages"
      class="gap-1.5 rounded-lg px-3 text-xs"
      aria-label="查看包"
    >
      <IconPackage size={14} stroke={1.5} />
      <span>包</span>
    </ToggleGroup.Item>
  </ToggleGroup.Root>
</div>

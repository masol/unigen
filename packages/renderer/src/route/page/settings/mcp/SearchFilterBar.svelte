<script lang="ts">
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import { IconFilterOff } from "@tabler/icons-svelte";
  import SearchBar from "../_shared/SearchBar.svelte";
  import { mcpStore } from "./mcpstore.svelte";

  let {
    filteredServerCount = 0,
  }: {
    filteredServerCount?: number;
  } = $props();

  const TRANSPORTS = [
    { value: "http", label: "HTTP" },
    { value: "sse", label: "SSE" },
    { value: "stdio", label: "stdio" },
  ] as const;

  /**
   * ToggleGroup `type="multiple"` 的 onValueChange 类型源自 bits-ui
   * （`string | string[]` 联合）。收窄到我们关心的字面量，避免 store
   * 上 `transportFilters` 类型漂移。
   */
  function handleTransportChange(value: string | string[]) {
    const arr = Array.isArray(value) ? value : [value];
    const valid = arr.filter(
      (v): v is "http" | "sse" | "stdio" =>
        v === "http" || v === "sse" || v === "stdio",
    );
    mcpStore.transportFilters = valid;
  }
</script>

<div class="flex flex-col gap-3">
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center">
    <div class="min-w-0 flex-1">
      <!--
        与 commands 的 `ExternalHelpManager` 完全一致的写法：
        - `bind:value` 与 store.searchQuery 双向绑定，实时过滤；
        - `oninput` 传空回调：SearchBar 的接口约定如此（commands 中用它做 debounce），
          此处不需要额外处理，value 已经由 `bind:value` 同步到 store。
      -->
      <SearchBar
        bind:value={mcpStore.searchQuery}
        placeholder="搜索服务名或 ID…"
        oninput={() => {}}
      />
    </div>

    <div
      class="flex shrink-0 flex-wrap items-center gap-2 self-start lg:self-auto"
    >
      <ToggleGroup.Root
        type="multiple"
        value={mcpStore.transportFilters}
        onValueChange={handleTransportChange}
        class="rounded-xl"
        aria-label="按传输协议筛选"
      >
        {#each TRANSPORTS as t (t.value)}
          <ToggleGroup.Item
            value={t.value}
            class="gap-1.5 rounded-lg px-3 text-xs"
            aria-label={`仅 ${t.label} 传输`}
            title={`按 ${t.label} 传输筛选`}
          >
            {t.label}
          </ToggleGroup.Item>
        {/each}
      </ToggleGroup.Root>

      <button
        type="button"
        aria-pressed={mcpStore.showOnlyEnabled}
        class={[
          "flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1 text-xs transition-all duration-200",
          mcpStore.showOnlyEnabled
            ? "border-primary/50 bg-primary/10 text-primary"
            : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
        ]}
        onclick={() => mcpStore.toggleShowOnlyEnabled()}
      >
        仅显示已启用
      </button>

      {#if mcpStore.isFiltering}
        <button
          type="button"
          class="ml-1 flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-xs text-muted-foreground transition-colors duration-200 hover:text-foreground"
          onclick={() => mcpStore.clearAllFilters()}
        >
          <IconFilterOff size={12} stroke={1.5} />
          清除
        </button>
      {/if}
    </div>
  </div>

  <!--
    固定高度预留位置，防止筛选提示的出现 / 消失引起布局抖动。
    - `min-h-4` = 1rem，正好容纳一行 `text-xs`（line-height: 1rem）；
    - `aria-live="polite"` 让屏幕阅读器在筛选时自动播报数量变化；
    - 内容本身用 `animate-fade-in`，只淡入不引起高度变化。
  -->
  <div class="min-h-4 text-xs text-muted-foreground" aria-live="polite">
    {#if mcpStore.isFiltering}
      <span class="animate-fade-in">
        找到 {filteredServerCount} 个 MCP 服务
      </span>
    {/if}
  </div>
</div>

<script lang="ts">
  import {
    Popover,
    PopoverContent,
    PopoverTrigger,
  } from "$lib/components/ui/popover";
  import { diagnosticsStore } from "$lib/store/diagnostics.svelte";
  import {
    IconAlertTriangle,
    IconCircleCheck,
    IconCircleX,
  } from "@tabler/icons-svelte";
  import DiagnosticsFooter from "./DiagnosticsFooter.svelte";
  import DiagnosticsHeader from "./DiagnosticsHeader.svelte";
  import DiagnosticsList from "./DiagnosticsList.svelte";
  import type { DiagnosticsTone, ViewMode } from "./types";

  let open = $state(false);
  let view = $state<ViewMode>("time");

  const total = $derived(diagnosticsStore.total);
  const errorCount = $derived(diagnosticsStore.errorCount);
  const warnCount = $derived(diagnosticsStore.warnCount);
  const isEmpty = $derived(diagnosticsStore.all.length === 0);

  const tone = $derived.by<DiagnosticsTone>(() => {
    if (errorCount > 0) return "error";
    if (warnCount > 0) return "warn";
    return "idle";
  });

  const triggerCountText = $derived(total > 99 ? "99+" : String(total));

  const triggerClass = $derived(
    tone === "error"
      ? "text-red-500 hover:text-red-600 hover:bg-muted/60"
      : tone === "warn"
        ? "text-amber-500 hover:text-amber-600 hover:bg-muted/60"
        : "text-muted-foreground hover:text-foreground hover:bg-muted/60",
  );

  const triggerTitle = $derived(
    total > 0
      ? `${total} 个问题（${errorCount} 错误 / ${warnCount} 警告）`
      : "无问题",
  );

  function handleClear(): void {
    diagnosticsStore.clear();
  }
</script>

<Popover bind:open>
  <PopoverTrigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        title={triggerTitle}
        class="flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-xs transition-all duration-200 {triggerClass}"
      >
        {#if tone === "idle"}
          <IconCircleCheck size={14} stroke={1.5} />
        {:else}
          {#if tone === "error"}
            <IconCircleX size={14} stroke={1.5} />
          {:else}
            <IconAlertTriangle size={14} stroke={1.5} />
          {/if}
          <span class="tabular-nums">{triggerCountText}</span>
        {/if}
      </button>
    {/snippet}
  </PopoverTrigger>

  <PopoverContent
    align="start"
    side="top"
    sideOffset={8}
    class="w-96 overflow-hidden p-0"
  >
    <DiagnosticsHeader
      {total}
      {isEmpty}
      {view}
      onViewChange={(v) => (view = v)}
      onClear={handleClear}
    />

    <DiagnosticsList {view} />

    {#if !isEmpty}
      <DiagnosticsFooter {errorCount} {warnCount} />
    {/if}
  </PopoverContent>
</Popover>

<script lang="ts">
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { diagnosticsStore } from "$lib/store/diagnostics.svelte";
  import autoAnimate from "@formkit/auto-animate";
  import DiagnosticGroup from "./DiagnosticGroup.svelte";
  import DiagnosticRow from "./DiagnosticRow.svelte";
  import DiagnosticsEmpty from "./DiagnosticsEmpty.svelte";
  import type { GroupBucket, ViewMode } from "./types";

  interface Props {
    view: ViewMode;
  }

  let { view }: Props = $props();

  const isEmpty = $derived(diagnosticsStore.all.length === 0);

  const groups = $derived.by<GroupBucket[]>(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const map = new Map<string, GroupBucket>();
    for (const d of diagnosticsStore.all) {
      const key = d.origin || "unknown";
      let bucket = map.get(key);
      if (!bucket) {
        bucket = {
          key,
          items: [],
          errorCount: 0,
          warnCount: 0,
          lastAt: 0,
        };
        map.set(key, bucket);
      }
      bucket.items.push(d);
      if (d.level === "error") bucket.errorCount += d.count;
      else if (d.level === "warn") bucket.warnCount += d.count;
      if (d.lastAt > bucket.lastAt) bucket.lastAt = d.lastAt;
    }
    return Array.from(map.values()).sort((a, b) => b.lastAt - a.lastAt);
  });
</script>

{#if isEmpty}
  <DiagnosticsEmpty />
{:else}
  <ScrollArea class="max-h-80">
    <div class="flex flex-col gap-0.5 p-2" use:autoAnimate>
      {#if view === "time"}
        {#each diagnosticsStore.all as item (item.id)}
          <DiagnosticRow {item} />
        {/each}
      {:else}
        {#each groups as group (group.key)}
          <DiagnosticGroup {group} />
        {/each}
      {/if}
    </div>
  </ScrollArea>
{/if}

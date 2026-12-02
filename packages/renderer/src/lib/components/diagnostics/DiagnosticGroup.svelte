<script lang="ts">
  import DiagnosticRow from "./DiagnosticRow.svelte";
  import type { GroupBucket } from "./types";

  interface Props {
    group: GroupBucket;
  }

  let { group }: Props = $props();
</script>

<div class="flex flex-col">
  <div class="flex items-center justify-between gap-2 px-2 pb-1 pt-2 text-xs">
    <span class="truncate font-medium text-muted-foreground" title={group.key}>
      {group.key}
    </span>
    <span class="shrink-0 text-xs text-muted-foreground">
      {#if group.errorCount > 0}
        <span class="text-red-500">{group.errorCount}E</span>
      {/if}
      {#if group.warnCount > 0}
        <span class="text-amber-500" class:ml-1={group.errorCount > 0}>
          {group.warnCount}W
        </span>
      {/if}
    </span>
  </div>

  {#each group.items as item (item.id)}
    <DiagnosticRow {item} />
  {/each}
</div>

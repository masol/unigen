<script lang="ts">
  import {
    IconAlertTriangle,
    IconCheck,
    IconCommand,
    IconMinus,
  } from "@tabler/icons-svelte";
  import type { KeybindingStatsData } from "./types";

  let { stats }: { stats: KeybindingStatsData } = $props();
</script>

{#snippet statCard(
  Icon: typeof IconCommand,
  value: number,
  label: string,
  bgClass: string,
  fgClass: string,
)}
  <div
    class="rounded-2xl border border-border/50 bg-card shadow-sm overflow-hidden
               transition-all duration-200 hover:shadow-lg hover:border-border"
  >
    <div class="flex items-center gap-3 p-6">
      <div
        class={[
          "flex items-center justify-center size-9 rounded-lg shrink-0",
          bgClass,
        ]}
      >
        <Icon size={20} stroke={1.5} class={fgClass} />
      </div>
      <div class="min-w-0">
        <p
          class="text-2xl font-semibold tracking-tight text-foreground tabular-nums"
        >
          {value}
        </p>
        <p class="text-xs text-muted-foreground mt-0.5">{label}</p>
      </div>
    </div>
  </div>
{/snippet}

<div class="grid grid-cols-2 lg:grid-cols-4 gap-6">
  {@render statCard(
    IconCommand,
    stats.total,
    "全部命令",
    "bg-primary/10",
    "text-primary",
  )}
  {@render statCard(
    IconCheck,
    stats.bound,
    "已绑定",
    "bg-primary/10",
    "text-primary",
  )}
  {@render statCard(
    IconMinus,
    stats.unbound,
    "未绑定",
    "bg-muted",
    "text-muted-foreground",
  )}
  {@render statCard(
    IconAlertTriangle,
    stats.conflicts,
    "冲突",
    stats.conflicts > 0 ? "bg-destructive/10" : "bg-muted",
    stats.conflicts > 0 ? "text-destructive" : "text-muted-foreground",
  )}
</div>

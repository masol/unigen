<script lang="ts">
  import { Badge } from "$lib/components/ui/badge";
  import { IconCategory, IconList, IconTrash } from "@tabler/icons-svelte";
  import type { ViewMode } from "./types";

  interface Props {
    total: number;
    isEmpty: boolean;
    view: ViewMode;
    onViewChange: (view: ViewMode) => void;
    onClear: () => void;
  }

  let { total, isEmpty, view, onViewChange, onClear }: Props = $props();
</script>

<div
  class="flex items-center justify-between gap-2 border-b border-border/50 px-4 py-2.5"
>
  <div class="flex items-center gap-2">
    <span class="text-sm font-medium tracking-tight text-foreground">问题</span>
    <Badge variant="secondary" class="rounded-lg px-1.5 py-0 text-xs">
      {total}
    </Badge>
  </div>

  <div class="flex items-center gap-1.5">
    <div
      class="flex items-center rounded-lg border border-border/50 bg-muted/40 p-0.5 text-xs transition-opacity duration-200 {isEmpty
        ? 'opacity-40'
        : ''}"
    >
      <button
        type="button"
        title="按时间排序"
        disabled={isEmpty}
        class="flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-all duration-200 disabled:cursor-not-allowed {view ===
        'time'
          ? 'bg-background text-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground'}"
        onclick={() => onViewChange("time")}
      >
        <IconList size={12} stroke={1.5} />
        <span>时间</span>
      </button>
      <button
        type="button"
        title="按来源分组"
        disabled={isEmpty}
        class="flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-all duration-200 disabled:cursor-not-allowed {view ===
        'group'
          ? 'bg-background text-foreground shadow-sm'
          : 'text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground'}"
        onclick={() => onViewChange("group")}
      >
        <IconCategory size={12} stroke={1.5} />
        <span>分组</span>
      </button>
    </div>

    <button
      type="button"
      title="清空全部"
      disabled={isEmpty}
      class="flex items-center justify-center rounded-lg p-1 text-muted-foreground transition-all duration-200 hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
      onclick={onClear}
    >
      <IconTrash size={14} stroke={1.5} />
    </button>
  </div>
</div>

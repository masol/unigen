<script lang="ts">
  interface Props {
    errorCount: number;
    warnCount: number;
  }

  let { errorCount, warnCount }: Props = $props();
</script>

<div
  class="flex items-center gap-2 border-t border-border/50 px-4 py-2 text-xs"
>
  <span class="text-muted-foreground">共</span>
  <span class={errorCount > 0 ? "text-red-500" : "text-muted-foreground"}>
    {errorCount} 错误
  </span>
  <span class="text-muted-foreground">·</span>
  <span class={warnCount > 0 ? "text-amber-500" : "text-muted-foreground"}>
    {warnCount} 警告
  </span>
</div>

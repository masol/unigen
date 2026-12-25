<script lang="ts">
  let { label }: { label: string } = $props();
</script>

<kbd
  class="inline-flex items-center justify-center rounded-lg border border-border/50 bg-muted
           px-2 py-0.5 text-[11px] font-semibold text-foreground shadow-sm
           min-w-6.5 h-6 select-none font-mono"
>
  {label}
</kbd>

<script lang="ts">
  import { IconSearch } from "@tabler/icons-svelte";

  let { title, hint }: { title: string; hint: string } = $props();
</script>

<div
  class="flex flex-col items-center justify-center py-20 text-center space-y-4 animate-fade-in"
>
  <div class="flex items-center justify-center size-16 rounded-2xl bg-muted">
    <IconSearch size={24} stroke={1.5} class="text-muted-foreground" />
  </div>
  <div class="space-y-1">
    <p class="text-sm font-medium text-foreground">{title}</p>
    <p class="text-xs text-muted-foreground">{hint}</p>
  </div>
</div>

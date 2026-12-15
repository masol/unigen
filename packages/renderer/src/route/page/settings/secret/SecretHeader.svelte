<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { IconKey, IconLoader2, IconRefresh } from "@tabler/icons-svelte";

  let {
    loading = false,
    onRefresh,
  }: {
    loading?: boolean;
    onRefresh?: () => void;
  } = $props();
</script>

<header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
  <div
    class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"
  >
    <div class="flex min-w-0 items-center gap-4">
      <div
        class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10"
      >
        <IconKey size={24} stroke={1.5} class="text-primary" />
      </div>

      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-foreground">
          鉴权
        </h1>
        <p class="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">
          加密存储的鉴权信息。AI
          只能管理名称，永远看不到鉴权用密码，无需担心泄密。
        </p>
      </div>
    </div>

    <Button
      variant="outline"
      class="gap-2 self-start rounded-xl sm:self-auto"
      disabled={loading}
      aria-busy={loading}
      onclick={() => onRefresh?.()}
    >
      {#if loading}
        <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        刷新中
      {:else}
        <IconRefresh size={16} stroke={1.5} />
        刷新
      {/if}
    </Button>
  </div>
</header>

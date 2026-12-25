<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { IconKeyboard, IconRefresh } from "@tabler/icons-svelte";

  let {
    resetDisabled,
    onReset,
  }: {
    resetDisabled: boolean;
    onReset: () => void;
  } = $props();
</script>

<header class="shrink-0 border-b border-border/50 px-8 lg:px-12 py-6 lg:py-8">
  <div class="flex items-center justify-between gap-6 flex-wrap">
    <div class="flex items-center gap-4 min-w-0">
      <div
        class="flex items-center justify-center size-11 rounded-xl bg-primary/10 shrink-0"
      >
        <IconKeyboard size={24} stroke={1.5} class="text-primary" />
      </div>
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-foreground">
          快捷键管理
        </h1>
        <p class="text-xs text-muted-foreground mt-1">
          自定义应用程序的键盘快捷方式，提升工作效率
        </p>
      </div>
    </div>

    <Button
      type="button"
      variant="outline"
      class="rounded-xl shrink-0 gap-2"
      onclick={onReset}
      disabled={resetDisabled}
      title="恢复默认快捷键方案"
    >
      <IconRefresh size={16} stroke={1.5} />
      重置为默认
    </Button>
  </div>
</header>

<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import {
    IconBooks,
    IconBulb,
    IconFolderOpen,
    IconLibrary,
    IconPlus,
  } from "@tabler/icons-svelte";

  let {
    totalCount = 0,
    totalDocs = 0,
    onCreate,
    onShowGuide,
    onOpenDirectory,
  }: {
    totalCount?: number;
    totalDocs?: number;
    onCreate?: () => void;
    /** 打开「推荐组织方式」弹窗。 */
    onShowGuide?: () => void;
    /** 在文件管理器中打开知识库目录。 */
    onOpenDirectory?: () => void;
  } = $props();
</script>

<header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
  <div
    class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"
  >
    <div class="flex min-w-0 items-center gap-3">
      <div
        class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10"
      >
        <IconBooks size={24} stroke={1.5} class="text-primary" />
      </div>

      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-foreground">
          知识库
        </h1>
        <p class="mt-1 text-xs text-muted-foreground">
          你的偏好和资料放这里。AI 帮你管。你能查看，也能调整。
        </p>

        <div
          class="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground"
        >
          <span class="inline-flex items-center gap-1.5">
            <IconLibrary size={14} stroke={1.5} />
            {totalCount} 个知识集
          </span>
          {#if totalDocs > 0}
            <span class="text-border">·</span>
            <span>{totalDocs} 个文档</span>
          {/if}
        </div>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-2 self-start sm:self-auto">
      <Button
        variant="ghost"
        size="icon"
        class="size-9 rounded-xl text-muted-foreground/70 transition-all duration-200 hover:text-foreground"
        aria-label="推荐组织方式"
        title="推荐组织方式"
        onclick={() => onShowGuide?.()}
      >
        <IconBulb size={16} stroke={1.5} />
      </Button>

      <Button
        variant="ghost"
        size="icon"
        class="size-9 rounded-xl text-muted-foreground/70 transition-all duration-200 hover:text-foreground"
        aria-label="打开知识库目录"
        title="打开知识库目录"
        onclick={() => onOpenDirectory?.()}
      >
        <IconFolderOpen size={16} stroke={1.5} />
      </Button>

      <Button class="gap-2 rounded-xl" onclick={() => onCreate?.()}>
        <IconPlus size={16} stroke={1.5} />
        新建知识集
      </Button>
    </div>
  </div>
</header>

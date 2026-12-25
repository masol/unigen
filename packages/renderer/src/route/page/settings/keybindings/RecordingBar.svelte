<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Separator } from "$lib/components/ui/separator";
  import { IconAlertTriangle } from "@tabler/icons-svelte";
  import Keycap from "./Keycap.svelte";
  import { parseComboForDisplay } from "./format";

  let {
    recordingCommandId,
    recordingLabel,
    conflictCommandId,
    conflictLabel,
    pendingCombo,
    onCancel,
    onOverride,
  }: {
    recordingCommandId: string;
    recordingLabel: string;
    conflictCommandId: string | null;
    conflictLabel: string;
    pendingCombo: string | null;
    onCancel: () => void;
    onOverride: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  void recordingCommandId;
</script>

{#snippet conflictKeys(combo: string)}
  {#each parseComboForDisplay(combo) as keyLabel, i (i + "-" + keyLabel)}
    <Keycap label={keyLabel} />
  {/each}
{/snippet}

<div
  class="fixed bottom-6 inset-x-0 z-50 flex justify-center pointer-events-none px-6
           animate-slide-up"
>
  {#if conflictCommandId && pendingCombo}
    <div
      class="rounded-2xl border border-destructive/20 bg-card/95 backdrop-blur-xl
                   shadow-xl pointer-events-auto animate-fade-in max-w-xl w-full"
      role="alertdialog"
      aria-label="快捷键冲突"
    >
      <div class="px-6 py-4 space-y-3">
        <div class="flex items-center gap-3">
          <div
            class="flex items-center justify-center size-8 rounded-xl bg-destructive/10 shrink-0"
          >
            <IconAlertTriangle
              size={16}
              stroke={1.5}
              class="text-destructive"
            />
          </div>
          <div class="min-w-0">
            <p class="text-sm font-medium text-foreground">快捷键冲突</p>
            <p class="text-xs text-muted-foreground truncate mt-0.5">
              该组合键已被「{conflictLabel}」使用
            </p>
          </div>
        </div>
        <div class="flex items-center justify-between gap-4">
          <div class="flex items-center gap-1 flex-wrap">
            {@render conflictKeys(pendingCombo)}
            <span class="text-xs text-muted-foreground ml-2">
              → {recordingLabel}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="rounded-xl gap-2"
              onclick={onCancel}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              class="rounded-xl gap-2"
              onclick={onOverride}
            >
              覆盖绑定
            </Button>
          </div>
        </div>
      </div>
    </div>
  {:else}
    <div
      class="rounded-2xl border border-primary/20 bg-card/95 backdrop-blur-xl
                   shadow-xl px-6 py-3 pointer-events-auto
                   flex items-center gap-4"
      role="status"
      aria-live="polite"
    >
      <div
        class="size-2.5 rounded-full bg-primary animate-pulse shrink-0"
      ></div>
      <p class="text-sm font-medium text-foreground">
        正在录制「{recordingLabel}」的快捷键
      </p>
      <Separator orientation="vertical" class="h-5 bg-border/30" />
      <p class="text-xs text-muted-foreground whitespace-nowrap">
        按下组合键 · 支持单键（如 Enter）· 按
        <kbd
          class="inline-flex items-center rounded-lg border border-border/50
                           bg-muted px-1.5 py-0.5 text-[10px] font-mono font-semibold
                           text-foreground mx-0.5"
        >
          Esc
        </kbd>
        取消
      </p>
    </div>
  {/if}
</div>

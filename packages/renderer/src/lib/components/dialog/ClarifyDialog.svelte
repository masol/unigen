<script lang="ts">
  import Message from "$lib/components/markdown/Message.svelte";
  import { Button } from "$lib/components/ui/button";
  import { Textarea } from "$lib/components/ui/textarea";
  import type { DialogComponentProps } from "$lib/types/dialog";

  type Props = DialogComponentProps<string | null> & {
    question?: string | null;
    options?: string[] | null;
  };

  const CUSTOM_VALUE = "__custom__";

  let { question = "", options = [], onClose, onCancel }: Props = $props();

  // 防御外部传入 null：默认值只在 undefined 时生效。
  const safeQuestion = $derived(typeof question === "string" ? question : "");
  const safeOptions = $derived(Array.isArray(options) ? options : []);
  const hasQuestion = $derived(safeQuestion.trim().length > 0);
  const hasOptions = $derived(safeOptions.length > 0);

  // "" = 未选择；"0"~"n-1" = 选项下标；CUSTOM_VALUE = 自定义回答
  let selected = $state<string>("");
  let customAnswer = $state("");

  const isCustom = $derived(selected === CUSTOM_VALUE);

  const canSubmit = $derived.by(() => {
    if (!hasOptions) return customAnswer.trim().length > 0;
    if (selected === "") return false;
    if (selected === CUSTOM_VALUE) return customAnswer.trim().length > 0;
    return true;
  });

  function handleSubmit() {
    if (!canSubmit) return;

    if (!hasOptions || selected === CUSTOM_VALUE) {
      onClose(customAnswer.trim());
      return;
    }

    const idx = Number(selected);
    if (Number.isInteger(idx) && safeOptions[idx] !== undefined) {
      onClose(safeOptions[idx]);
    }
  }

  function handleTextareaKeydown(event: KeyboardEvent) {
    if (event.isComposing) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      handleSubmit();
    }
  }
</script>

<div class="flex w-full flex-col gap-5">
  <h2 class="text-lg font-medium text-foreground">请澄清细节</h2>

  {#if hasQuestion}
    <div class="rounded-2xl border border-border/50 bg-muted/30 p-4">
      <Message message={{ content: safeQuestion }} />
    </div>
  {/if}

  {#if !hasOptions}
    <Textarea
      bind:value={customAnswer}
      rows={3}
      placeholder="填写你的回答…"
      class="rounded-xl border-border/50 text-sm"
      onkeydown={handleTextareaKeydown}
    />
  {:else}
    <div class="space-y-3">
      {#each safeOptions as opt, i (i)}
        <label
          class={[
            "flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-all duration-200",
            selected === String(i)
              ? "border-primary/40 bg-primary/5 shadow-sm"
              : "border-border/50 bg-background hover:border-primary/30 hover:bg-muted/40",
          ]}
        >
          <input
            type="radio"
            name="clarify-option"
            value={String(i)}
            bind:group={selected}
            class="mt-1 accent-primary"
          />
          <span class="whitespace-pre-wrap wrap-break-word text-sm text-foreground">
            {opt}
          </span>
        </label>
      {/each}

      <label
        class={[
          "flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-all duration-200",
          isCustom
            ? "border-primary/40 bg-primary/5 shadow-sm"
            : "border-border/50 bg-background hover:border-primary/30 hover:bg-muted/40",
        ]}
      >
        <input
          type="radio"
          name="clarify-option"
          value={CUSTOM_VALUE}
          bind:group={selected}
          class="mt-1 accent-primary"
        />
        <span class="text-sm text-foreground">其他补充</span>
      </label>

      {#if isCustom}
        <Textarea
          bind:value={customAnswer}
          rows={3}
          placeholder="填写你的回答…"
          class="rounded-xl border-border/50 text-sm"
          onfocus={() => (selected = CUSTOM_VALUE)}
          onkeydown={handleTextareaKeydown}
        />
      {/if}
    </div>
  {/if}

  <div
    class="flex flex-col-reverse gap-2 border-t border-border/50 pt-4 sm:flex-row sm:justify-end"
  >
    <Button variant="outline" class="rounded-xl" onclick={onCancel}>
      取消
    </Button>
    <Button class="rounded-xl" onclick={handleSubmit} disabled={!canSubmit}>
      提交
    </Button>
  </div>
</div>

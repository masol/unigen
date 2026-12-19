<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/ChatReasoningSelect.svelte -->
<!-- 思考深度快捷选择 · 下拉即用 · 「自动」= 不覆盖 · 具体级别（含"默认（供应商默认值）"）= 覆盖 -->
<!-- reasoning 允许三种语义：null（不覆盖）/ "provider-default"（覆盖但交给供应商）/ 具体级别 -->
<script lang="ts">
  import { REASONING_LABELS } from "$lib/components/leftside/model-config/model-config.types";
  import * as Select from "$lib/components/ui/select";
  import { modelConfigStore } from "$lib/store/local/model-config.store.svelte";
  import type { ReasoningLevel } from "@app/main/types";
  import { IconBrain } from "@tabler/icons-svelte";

  let { disabled = false }: { disabled?: boolean } = $props();

  /**
   * reasoning → Select value：
   *   null                      → ""   （自动 / 不覆盖）
   *   "provider-default" / 级别 → 原值（覆盖）
   */
  let value = $derived(modelConfigStore.reasoning ?? "");

  /**
   * 触发器使用紧凑标签，避免工具栏被长文案（如"自动（供应商默认值）"）撑宽。
   * 下拉列表中仍保留 REASONING_LABELS 完整文案，兼顾可读性与可及性。
   */
  function shortReasoning(v: string): string {
    switch (v) {
      case "provider-default":
        return "默认";
      case "none":
        return "关闭";
      case "minimal":
        return "极简";
      case "low":
        return "快速";
      case "medium":
        return "平衡";
      case "high":
        return "深度";
      case "xhigh":
        return "极限";
      case "max":
        return "最大";
      default:
        return v;
    }
  }

  let label = $derived(value ? shortReasoning(value) : "自动");

  function handleChange(next: string | undefined) {
    const v = next ?? "";
    if (!v) {
      // 选「自动」→ 关闭覆盖（reasoning = null）。
      // 必须走 setReasoning：store 的落盘（scheduleSave）与内部状态同步
      // 都挂在这个 setter 上；直接按字段赋值会绕过它，导致
      //   1) 不落盘（现象：「没设置上」）；
      //   2) 若 store 内部为私有 $state + getter/setter，赋值被静默丢弃，
      //      $derived 的 value 不变 → 触发器 label 也不变（现象：「toolbar 不变」）。
      modelConfigStore.setReasoning(null);
      return;
    }
    // 选具体级别（含 "provider-default"）→ 覆盖为指定级别
    modelConfigStore.setReasoning(v as ReasoningLevel);
  }

  const options = Object.entries(REASONING_LABELS) as [
    ReasoningLevel,
    string,
  ][];
</script>

<Select.Root type="single" {value} onValueChange={handleChange}>
  <Select.Trigger
    {disabled}
    aria-label={`思考深度：${label}`}
    title={`思考深度：${label}`}
    class="group flex h-8 w-auto min-w-16 max-w-36 items-center gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs text-muted-foreground shadow-none ring-offset-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-[0.98] active:bg-accent/80 focus:outline-none focus:ring-0 focus:ring-offset-0 disabled:cursor-not-allowed disabled:hover:bg-transparent [&>span]:min-w-0 [&>span]:truncate"
  >
    <IconBrain size={16} stroke={1.5} class="shrink-0" />
    <span class="min-w-0 flex-1 truncate text-left font-medium text-foreground">
      {label}
    </span>
  </Select.Trigger>

  <Select.Content class="w-60 rounded-xl">
    <Select.Item value="">自动（由岗位说明书决定）</Select.Item>
    {#each options as [level, text] (level)}
      <Select.Item value={level}>{text}</Select.Item>
    {/each}
  </Select.Content>
</Select.Root>
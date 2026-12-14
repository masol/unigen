<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/ChatModelSelect.svelte -->
<!-- 模型快捷选择 · 下拉即用 · 「自动」= 不覆盖 · 具体模型 = 自动覆盖 -->
<!-- 与 model-config 的 userSelModelEnabled / userSelModelDefault 共享同一份 store，双向同步 -->
<script lang="ts">
  import { prettyModel } from "$lib/components/leftside/model-config/model-config.types";
  import * as Select from "$lib/components/ui/select";
  import { configStore } from "$lib/store/config.svelte";
  import { modelConfigStore } from "$lib/store/local/model-config.store.svelte";
  import { IconRobot } from "@tabler/icons-svelte";

  let { disabled = false }: { disabled?: boolean } = $props();

  /**
   * 折叠 userSelModelEnabled + userSelModelDefault → 单一 Select value：
   *   ""                → 自动（不覆盖，跟随用户配置 / 项目默认）
   *   "provider::model" → 覆盖并指定了具体模型
   * 空字符串是 Select 的合法 value（与 ModelSelector.svelte 用法一致），
   * 因此无需引入额外 sentinel。
   */
  let value = $derived.by(() => {
    if (!modelConfigStore.userSelModelEnabled) return "";
    return modelConfigStore.userSelModelDefault ?? "";
  });

  /** 触发器只展示模型 id 部分，避免 "provider / model" 撑宽工具栏 */
  function shortModel(v: string): string {
    const idx = v.indexOf("::");
    return idx === -1 ? v : v.slice(idx + 2);
  }

  let label = $derived(value ? shortModel(value) : "自动");

  function handleChange(next: string | undefined) {
    const v = next ?? "";
    if (!v) {
      // 选「自动」→ 关闭覆盖；保留 userSelModelDefault 便于下次切回
      modelConfigStore.userSelModelEnabled = false;
      return;
    }
    modelConfigStore.userSelModelEnabled = true;
    modelConfigStore.userSelModelDefault = v;
  }
</script>

<Select.Root type="single" {value} onValueChange={handleChange}>
  <Select.Trigger
    {disabled}
    aria-label={`模型：${label}`}
    title={`模型：${label}`}
    class="group flex h-8 w-auto min-w-18 max-w-48 items-center gap-1.5 rounded-lg border-0 bg-transparent px-2 text-xs text-muted-foreground shadow-none ring-offset-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-[0.98] active:bg-accent/80 focus:outline-none focus:ring-0 focus:ring-offset-0 disabled:cursor-not-allowed disabled:hover:bg-transparent [&>span]:min-w-0 [&>span]:truncate"
  >
    <IconRobot size={16} stroke={1.5} class="shrink-0" />
    <span class="min-w-0 flex-1 truncate text-left font-medium text-foreground">
      {label}
    </span>
  </Select.Trigger>

  <Select.Content class="w-[18rem] rounded-xl">
    <Select.Item value="">自动（由岗位说明书决定）</Select.Item>
    {#each configStore.llmModels as model (model)}
      <Select.Item value={model}>{prettyModel(model)}</Select.Item>
    {/each}
  </Select.Content>
</Select.Root>

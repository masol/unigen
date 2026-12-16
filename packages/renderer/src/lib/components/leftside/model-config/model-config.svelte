<!-- packages/renderer/src/lib/components/leftside/model-config/model-config.svelte -->
<script lang="ts">
  import { Switch } from "$lib/components/ui/switch";
  import { modelConfigStore } from "$lib/store/local/model-config.store.svelte";
  import { location, push } from "@keenmate/svelte-spa-router";
  import { onMount } from "svelte";
  import DebouncedNumberInput from "./DebouncedNumberInput.svelte";
  import { DEFAULT_TEMPERATURE, NAV_SECTIONS } from "./model-config.types";
  import ModelConfigSection from "./ModelConfigSection.svelte";
  import ModelSelector from "./ModelSelector.svelte";
  import ReasoningLevelSelect from "./ReasoningLevelSelect.svelte";
  import SettingRow from "./SettingRow.svelte";
  import TemperatureSlider from "./TemperatureSlider.svelte";

  type Props = {
    onsettingschange?: (payload: Record<string, unknown>) => void;
  };

  let { onsettingschange }: Props = $props();

  let openSections = $state<Record<string, boolean>>({ model: true });

  function toggleSection(id: string) {
    openSections = openSections[id] ? {} : { [id]: true };
  }

  function isSectionOpen(id: string): boolean {
    return openSections[id] ?? false;
  }

  function toggleModelOverride(enabled: boolean) {
    modelConfigStore.setUserSelModelEnabled(enabled);
  }

  onMount(() => {
    if (location() !== "/") {
      push("/");
    }
  });

  let lastDispatched = "";

  // 只负责通知父组件 payload 变化，不再承担落盘责任。
  // 落盘由 store 内所有 public setter 统一通过 this.scheduleSave() 承担，
  // 并由 ESLint no-restricted-syntax 规则（见 store 顶部注释）保证不遗漏。
  $effect(() => {
    const serialized = JSON.stringify(modelConfigStore.payload);
    if (serialized === lastDispatched) return;
    lastDispatched = serialized;
    onsettingschange?.(modelConfigStore.payload);
  });
</script>

<div class="space-y-3">
  <div
    class="rounded-xl border border-border/50 bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
  >
    先打开覆盖开关，然后设置。
  </div>

  {#each NAV_SECTIONS as section (section.id)}
    <ModelConfigSection
      title={section.label}
      description={section.description}
      icon={section.icon}
      open={isSectionOpen(section.id)}
      onopenchange={() => toggleSection(section.id)}
      overriddenCount={modelConfigStore.overrideCountBySection[section.id] ?? 0}
    >
      {#if section.id === "model"}
        <div class="space-y-3">
          <SettingRow
            label="模型"
            overridden={modelConfigStore.userSelModelEnabled}
            ontoggle={toggleModelOverride}
            help="指定AI使用的模型。"
          >
            <ModelSelector />
          </SettingRow>

          <SettingRow
            label="思考深度"
            overridden={modelConfigStore.reasoning !== null}
            ontoggle={(v) =>
              modelConfigStore.setReasoning(v ? "provider-default" : null)}
            help="并非所有模型都支持全部级别；不支持时就近降级。"
          >
            <ReasoningLevelSelect />
          </SettingRow>
        </div>
      {:else if section.id === "basic"}
        <div class="space-y-3">
          <SettingRow
            label="最大步数"
            overridden={modelConfigStore.maxSteps !== null}
            ontoggle={(v) => modelConfigStore.setMaxSteps(v ? 30 : null)}
            help="数值越大允许越复杂的任务。"
          >
            {#if modelConfigStore.maxSteps !== null}
              <DebouncedNumberInput
                value={modelConfigStore.maxSteps}
                min={1}
                onchange={(v) => modelConfigStore.setMaxSteps(v)}
                class="rounded-xl"
              />
            {/if}
          </SettingRow>

          <SettingRow
            label="流式输出"
            overridden={modelConfigStore.streaming !== null}
            ontoggle={(v) => modelConfigStore.setStreaming(v ? true : null)}
            help="仅对根 Agent 生效。"
          >
            {#if modelConfigStore.streaming !== null}
              <div
                class="flex items-center justify-between rounded-lg border border-border/40 px-3 py-2"
              >
                <span class="text-sm">开启流式输出</span>
                <Switch
                  checked={modelConfigStore.streaming}
                  onCheckedChange={(v) => modelConfigStore.setStreaming(v)}
                />
              </div>
            {/if}
          </SettingRow>

          <SettingRow
            label="历史消息"
            overridden={modelConfigStore.history !== null}
            ontoggle={(v) => modelConfigStore.setHistory(v ? -1 : null)}
            help="-1 全部历史 · 0 禁用 · 正整数 = 最近 N 条。"
          >
            {#if modelConfigStore.history !== null}
              <DebouncedNumberInput
                value={modelConfigStore.history}
                min={-1}
                onchange={(v) => modelConfigStore.setHistory(v)}
                class="rounded-xl"
              />
            {/if}
          </SettingRow>
        </div>
      {:else if section.id === "sampling"}
        <div class="space-y-3">
          <SettingRow
            label="创意度"
            overridden={modelConfigStore.temperature !== null}
            ontoggle={(v) =>
              modelConfigStore.setTemperature(v ? DEFAULT_TEMPERATURE : null)}
            help="事实问答、代码生成建议 0.0–0.3；日常对话 0.5–0.8；创意写作 0.8 以上。"
          >
            <TemperatureSlider />
          </SettingRow>

          <SettingRow
            label="输出长度上限"
            overridden={modelConfigStore.maxOutputTokens !== null}
            ontoggle={(v) =>
              modelConfigStore.setMaxOutputTokens(v ? 8192 : null)}
            help="过小可能导致回答被截断，过大可能增加费用。"
          >
            {#if modelConfigStore.maxOutputTokens !== null}
              <DebouncedNumberInput
                value={modelConfigStore.maxOutputTokens}
                min={1}
                onchange={(v) => modelConfigStore.setMaxOutputTokens(v)}
                class="rounded-xl"
              />
            {/if}
          </SettingRow>
        </div>
      {:else if section.id === "tools"}
        <div class="space-y-3">
          <SettingRow
            label="工具调用并发上限"
            overridden={modelConfigStore.toolCallConcurrency !== null}
            ontoggle={(v) =>
              modelConfigStore.setToolCallConcurrency(v ? 4 : null)}
            help="并发过高可能触发 Provider 限流；过低会增加总耗时。"
          >
            {#if modelConfigStore.toolCallConcurrency !== null}
              <DebouncedNumberInput
                value={modelConfigStore.toolCallConcurrency}
                min={1}
                onchange={(v) => modelConfigStore.setToolCallConcurrency(v)}
                class="rounded-xl"
              />
            {/if}
          </SettingRow>

          <SettingRow
            label="严格工具调用"
            overridden={modelConfigStore.strict !== null}
            ontoggle={(v) => modelConfigStore.setStrict(v ? true : null)}
            help="并非所有模型/Provider 都支持 strict 模式。"
          >
            {#if modelConfigStore.strict !== null}
              <div
                class="flex items-center justify-between rounded-lg border border-border/40 px-3 py-2"
              >
                <span class="text-sm">启用 strict 模式</span>
                <Switch
                  checked={modelConfigStore.strict}
                  onCheckedChange={(v) => modelConfigStore.setStrict(v)}
                />
              </div>
            {/if}
          </SettingRow>

          <SettingRow
            label="总超时"
            overridden={modelConfigStore.timeoutTotalMs !== null}
            ontoggle={(v) =>
              modelConfigStore.setTimeoutTotalMs(v ? 120000 : null)}
            help="复杂多步任务可能需要更长。"
          >
            {#if modelConfigStore.timeoutTotalMs !== null}
              <div class="flex items-center gap-2">
                <DebouncedNumberInput
                  value={modelConfigStore.timeoutTotalMs}
                  min={1000}
                  onchange={(v) => modelConfigStore.setTimeoutTotalMs(v)}
                  class="rounded-xl"
                />
                <span class="text-sm text-muted-foreground">ms</span>
              </div>
            {/if}
          </SettingRow>
        </div>
      {/if}
    </ModelConfigSection>
  {/each}
  <!-- 与右侧面板按钮的分隔竖线 -->
  <div class="h-4 w-px shrink-0 bg-border" aria-hidden="true"></div>
</div>

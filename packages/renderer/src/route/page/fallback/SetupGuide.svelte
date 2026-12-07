<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import type { Step } from "$lib/components/ui/walkthrough/ctx";
  import { layoutStore } from "$lib/store/ui/layout.svelte";
  import { tourStore } from "$lib/store/ui/tour.svelte";
  import { delay } from "$lib/utils/promise";
  import { push } from "@keenmate/svelte-spa-router";
  import {
    IconAdjustments,
    IconArrowRight,
    IconClipboardText,
    IconPlugConnected,
  } from "@tabler/icons-svelte";

  const SettingId = "settings";
  const steps: Step[] = [
    {
      target: "botactivity-settings",
      title: "点击设置",
      description: "打开设置侧边栏",
      position: "right",
    },
    {
      target: "settings-models-all",
      title: "点击 AIGC",
      description: "打开生成式模型设置界面",
      position: "bottom",
    },
    {
      target: "settings-aigc-details",
      title: "AIGC 设置页",
      description: "添加供应商，启用模型。",
      position: "left",
    },
    {
      target: "headerbar-goHome",
      title: "回到工作台",
      description: "随时点这里，回到工作台。",
      position: "bottom",
    },
  ];

  async function tourNext(curId: number) {
    if (curId === 0) {
      // 打开设置。
      if (layoutStore.activeActivity !== SettingId || !layoutStore.isLeftOpen) {
        layoutStore.handleActivityClick(SettingId);
        await delay(100);
      }
    } else if (curId === 1) {
      push("/settings/models/llm");
      await delay(100);
      const el = document.getElementById("settings-aigc-details");
      // const container = document.querySelector("[data-scroll-area-viewport]");

      if (el) {
        el.scrollIntoView({
          behavior: "smooth",
        });
        await delay(100);
      }
    }
  }

  async function handleStart() {
    tourStore.start(steps, tourNext);
  }

  const highlights = [
    {
      icon: IconClipboardText,
      title: "模板就是办事流程",
      desc: "一个模板对应一个主目标。流程写清楚，AI 照着做。用大白话写，可看可改。",
    },
    {
      icon: IconAdjustments,
      title: "AI 只按流程做",
      desc: "拆不拆、怎么拆，看办事流程。AI 不自作主张。临时任务要不要叫“外援”，你决定。结果更稳。",
    },
    {
      icon: IconPlugConnected,
      title: "哪步不对，改哪步",
      desc: "直接改流程里对应的大白话。下次按新流程做。不是临时拼技能。",
    },
  ];

  const agentComparison = [
    {
      title: "常见 Agent",
      tone: "muted",
      items: [
        "给目标，自己拆任务。",
        "自己找帮手。",
        "中间过程看不见。",
        "结果可能漂移。",
      ],
    },
    {
      title: "Unigen",
      tone: "card",
      items: [
        "按办事流程做。",
        "临时任务是否叫“外援”，你决定。",
        "办事流程用大白话，可看可改。",
        "结果更可预期。",
      ],
    },
  ] as const;
</script>

<section
  class="mx-auto flex w-full max-w-7xl animate-fade-in flex-col gap-10 px-6 pt-6 lg:px-10 xl:px-12"
  aria-label="配置引导"
>
  <div class="flex flex-col items-center gap-6">
    <div class="space-y-2 text-center">
      <h2 class="text-2xl font-semibold tracking-tight text-foreground">
        先启用一个文本模型
      </h2>
      <p class="text-sm text-muted-foreground">
        至少启用 1 个文本模型，才能开始使用。配置完成后自动解锁。
      </p>
    </div>
    <Button class="rounded-xl" onclick={handleStart}>
      开始配置教程
      <IconArrowRight size={20} stroke={1.5} class="ml-2" />
    </Button>
  </div>

  <!--╭─────────────────────────────────────────────────────╮ -->
  <!-- │ 一句话讲清 Unigen 的用法（短句，便于扫读）              │ -->
  <!-- ╰─────────────────────────────────────────────────────╯ -->
  <div
    class="rounded-2xl border border-dashed border-border/60 bg-muted/30 p-6 lg:p-8"
  >
    <h3 class="text-sm font-medium text-foreground">Unigen 怎么用</h3>
    <ul
      class="mt-3 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground"
    >
      <li>一个主目标，一个项目，一条主办事流程。</li>
      <li>办事流程用大白话写，可看可改。</li>
      <li>改“办事流程”的临时任务，呼叫“外援”。</li>
    </ul>
  </div>

  <!--╭─────────────────────────────────────────────────────╮ -->
  <!-- │ 宽屏三列，窄屏单列                                     │ -->
  <!-- ╰─────────────────────────────────────────────────────╯ -->
  <div class="space-y-4">
    <p class="text-xs text-muted-foreground">核心用法</p>
    <div class="grid grid-cols-1 gap-4 lg:grid-cols-3 lg:items-stretch">
      {#each highlights as item (item.title)}
        {@const Icon = item.icon}
        <div
          class="flex gap-4 rounded-2xl border border-border/50 bg-card p-6 shadow-sm lg:h-full lg:flex-col lg:gap-5"
        >
          <Icon
            size={32}
            stroke={1.5}
            class="mt-0.5 shrink-0 text-muted-foreground lg:mt-0"
          />
          <div class="space-y-1.5">
            <h3 class="font-medium text-foreground">{item.title}</h3>
            <p class="text-sm leading-relaxed text-muted-foreground">
              {item.desc}
            </p>
          </div>
        </div>
      {/each}
    </div>
  </div>

  <!--╭─────────────────────────────────────────────────────╮ -->
  <!-- │ 和“自调度 Agent”的区别（对比框）                        │ -->
  <!-- ╰─────────────────────────────────────────────────────╯ -->
  <div
    class="space-y-4 rounded-2xl border border-border/50 bg-card p-6 shadow-sm lg:p-8"
  >
    <p class="text-xs text-muted-foreground">和常见 Agent（自调度）的区别</p>

    <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
      {#each agentComparison as item (item.title)}
        <div
          class={`rounded-xl border border-border/60 p-4 ${
            item.tone === "muted" ? "bg-muted/30" : "bg-card"
          }`}
        >
          <p class="text-sm font-medium text-foreground">{item.title}</p>
          <ul
            class="mt-2 list-disc space-y-1 pl-5 text-sm leading-relaxed text-muted-foreground"
          >
            {#each item.items as text (text)}
              <li>{text}</li>
            {/each}
          </ul>
        </div>
      {/each}
    </div>

    <p class="text-xs leading-relaxed text-muted-foreground">
      “外援”用于与主目标有关的临时任务。比如修改“办事流程”。
    </p>
  </div>
</section>

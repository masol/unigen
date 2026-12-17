<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import type { Step } from "$lib/components/ui/walkthrough/ctx";
  import { layoutStore } from "$lib/store/ui/layout.svelte";
  import { tourStore } from "$lib/store/ui/tour.svelte";
  import { delay } from "$lib/utils/promise";
  import { push } from "@keenmate/svelte-spa-router";
  import { IconArrowRight, IconChevronDown } from "@tabler/icons-svelte";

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

  // 一句话建立概念：全是短词，扫一眼就懂。
  const oneLine = "带出你的专属 AI 团队";

  // 一句补充：说定的干法会固定下来（本质放折叠区）。
  const oneLineSub = "说定的干法就固定下来，下次它照办。";

  // 关键词链：概念=三个动作，和下面第 3 节三张卡一一对应。
  const conceptChain = ["交代任务", "看哪儿不对", "纠一次", "以后照办"];

  // 三个名词，各一句（细节放折叠区）。
  const words = [
    { term: "团队", gloss: "谁先干、干完交谁。" },
    { term: "岗位说明书", gloss: "怎么干就写在这，能看能改。" },
    { term: "外援", gloss: "你说哪不对，它改说明书。" },
  ];

  // 重心：怎么操作。每步一句短话 + 一句真会说的台词。
  const howto = [
    {
      n: "1",
      title: "交代任务",
      desc: "说清做什么、要什么样。",
      sample: "你：把这个月客户反馈整理一页要点",
    },
    {
      n: "2",
      title: "看哪儿不对",
      desc: "不满意就直接说。",
      sample: "你：太啰嗦，先列 3 条要点",
    },
    {
      n: "3",
      title: "纠一次，以后照办",
      desc: "写进说明书，下次不用再说。",
      sample: "外援：写作岗说明书已更新",
    },
  ];

  const compareRows: Array<[string, string, string]> = [
    ["不满意", "再说一遍 / 重开对话", "说哪儿不对，纠一次就改"],
    ["中途", "看不见", "每一步都留在项目里"],
    ["最后留下", "一堆聊天记录", "一支能复用的团队"],
  ];
</script>

<section
  class="mx-auto flex w-full max-w-4xl animate-fade-in flex-col gap-8 px-6 pt-8 pb-12 lg:px-10"
  aria-label="配置引导"
>
  <!--╭─────────────────────────────────────────────────────╮ -->
  <!-- │ 1 · 先说清系统状态，再给出下一步（空状态：状态 + 出口） │ -->
  <!-- ╰─────────────────────────────────────────────────────╯ -->
  <div class="flex flex-col items-center gap-5 text-center">
    <span
      class="rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-700 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300"
    >
      还差一步
    </span>
    <div class="space-y-2">
      <h2 class="text-2xl font-semibold tracking-tight text-foreground">
        先启用一个文本模型
      </h2>
      <p class="text-sm leading-relaxed text-muted-foreground">
        活靠模型干。启用 1 个文本模型，这页自动变成工作台。
      </p>
    </div>
    <div class="flex flex-wrap items-center justify-center gap-3">
      <Button class="rounded-xl" onclick={handleStart}>
        开始配置教程
        <IconArrowRight size={20} stroke={1.5} class="ml-2" />
      </Button>
      <button
        type="button"
        class="text-sm text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground"
        onclick={() => push("/settings/models/llm")}
      >
        自己去设置页
      </button>
    </div>
    <p class="text-xs text-muted-foreground">
      4 步 · 约 1 分钟，跟着点就行。
    </p>
  </div>

  <!--╭─────────────────────────────────────────────────────╮ -->
  <!-- │ 2 · 一句话建概念（先是什么，再怎么用）               │ -->
  <!-- ╰─────────────────────────────────────────────────────╯ -->
  <div
    class="rounded-2xl border border-border/50 bg-card p-6 shadow-sm lg:p-8"
  >
    <p class="text-xs tracking-wide text-muted-foreground">这是什么</p>
    <p
      class="mt-2 text-lg leading-relaxed font-medium text-foreground lg:text-xl"
    >
      {oneLine}
    </p>
    <div class="mt-4 flex flex-wrap items-center gap-2 text-sm">
      {#each conceptChain as k, i (k)}
        <span
          class="rounded-lg bg-muted/60 px-2.5 py-1 font-medium text-foreground"
        >
          {k}
        </span>
        {#if i < conceptChain.length - 1}
          <span class="text-muted-foreground">→</span>
        {/if}
      {/each}
    </div>
    <p class="mt-3 text-sm leading-relaxed text-muted-foreground">
      {oneLineSub}
    </p>
    <div class="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
      {#each words as word (word.term)}
        <div class="rounded-xl bg-muted/40 px-4 py-3">
          <p class="text-sm font-medium text-foreground">{word.term}</p>
          <p class="mt-1 text-xs leading-relaxed text-muted-foreground">
            {word.gloss}
          </p>
        </div>
      {/each}
    </div>
  </div>

  <!--╭─────────────────────────────────────────────────────╮ -->
  <!-- │ 3 · 重心：怎么操作（三步循环 + 一句真实台词）           │ -->
  <!-- ╰─────────────────────────────────────────────────────╯ -->
  <div class="space-y-4">
    <div class="space-y-1">
      <h3 class="text-base font-semibold text-foreground">怎么用</h3>
      <p class="text-sm leading-relaxed text-muted-foreground">
        就三下，转一圈就顺。
      </p>
    </div>

    <div class="grid grid-cols-1 gap-4 md:grid-cols-3 md:items-stretch">
      {#each howto as step (step.n)}
        <div
          class="flex flex-col gap-3 rounded-2xl border border-border/50 bg-card p-5 shadow-sm"
        >
          <span
            class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-foreground text-xs font-semibold text-background"
          >
            {step.n}
          </span>
          <p class="font-medium text-foreground">{step.title}</p>
          <p class="text-sm leading-relaxed text-muted-foreground">
            {step.desc}
          </p>
          <p
            class="mt-auto rounded-lg bg-muted/40 px-3 py-2 text-[13px] leading-relaxed text-foreground/80"
          >
            {step.sample}
          </p>
        </div>
      {/each}
    </div>

    <p
      class="rounded-xl border border-border/60 bg-muted/30 px-4 py-3 text-xs leading-relaxed text-muted-foreground"
    >
      小抄：说清「怎么改」→ 一轮到位；只说「不好」→ 多转一轮。
    </p>
  </div>

  <!--╭─────────────────────────────────────────────────────╮ -->
  <!-- │ 4 · 想多了解再展开（渐进披露，默认收起）              │ -->
  <!-- ╰─────────────────────────────────────────────────────╯ -->
  <div class="space-y-2">
    <details
      class="group overflow-hidden rounded-xl border border-border/50 bg-card"
    >
      <summary
        class="flex cursor-pointer items-center justify-between gap-3 px-5 py-4 text-sm font-medium text-foreground"
      >
        它和普通 AI 有什么不一样？
        <IconChevronDown
          size={16}
          stroke={1.5}
          class="shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
        />
      </summary>
      <div class="border-t border-border/50 px-5 py-4">
        <div class="overflow-x-auto">
          <table class="w-full min-w-105 text-left text-sm">
            <thead>
              <tr class="text-xs text-muted-foreground">
                <th class="py-2 pr-3 font-medium"></th>
                <th class="py-2 pr-3 font-medium">普通 AI</th>
                <th class="py-2 font-medium">Unigen 的团队</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border/50">
              {#each compareRows as row (row[0])}
                <tr>
                  <td class="py-2.5 pr-3 whitespace-nowrap text-foreground">
                    {row[0]}
                  </td>
                  <td class="py-2.5 pr-3 text-muted-foreground">{row[1]}</td>
                  <td class="py-2.5 text-foreground">{row[2]}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
        <p class="mt-3 text-xs leading-relaxed text-muted-foreground">
          普通 AI 是成品助手，直接使唤。Unigen 是装配台：几个岗位、谁先干、交谁——说一遍就装好。说定的干法 = 一条固定工作流：别人写代码搭，你带一遍就有。
        </p>
      </div>
    </details>

    <details
      class="group overflow-hidden rounded-xl border border-border/50 bg-card"
    >
      <summary
        class="flex cursor-pointer items-center justify-between gap-3 px-5 py-4 text-sm font-medium text-foreground"
      >
        几个词的意思
        <IconChevronDown
          size={16}
          stroke={1.5}
          class="shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
        />
      </summary>
      <div class="border-t border-border/50 px-5 py-4">
        <ul
          class="list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground"
        >
          <li>
            <span class="text-foreground">项目</span
            >：一个目标一个文件夹，关掉再开还在。
          </li>
          <li>
            <span class="text-foreground">团队</span
            >：几个岗位 + 谁先干、干完交谁。
          </li>
          <li>
            <span class="text-foreground">岗位说明书</span
            >：这岗位怎么干、干到哪算完，大白话能改。
          </li>
          <li>
            <span class="text-foreground">外援</span
            >：临时叫来的手；最常干的是按你说的改说明书。
          </li>
          <li>
            <span class="text-foreground">模板</span
            >：别人调好的团队或外援，装上就用。
          </li>
        </ul>
      </div>
    </details>
  </div>
</section>

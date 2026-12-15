<script lang="ts">
  import { configStore } from "$lib/store/config.svelte";
  import { projectStore } from "$lib/store/project.svelte";
  import { IconSourceCode } from "@tabler/icons-svelte";
  import ProjectOpening from "./ProjectOpening.svelte";
  import RecentProjects from "./RecentProjects.svelte";
  import SetupGuide from "./SetupGuide.svelte";
  import WelcomeActions from "./WelcomeActions.svelte";

  let blocking = $derived(configStore.llmModelCount === 0);
</script>

<!--
  三层结构的职责:
    外层 .outer: flex flex-col + w-full, 建立纵向布局 context 并强制撑满 ScrollArea Viewport
                 (对 bits-ui 的 display:table 中间层尤其关键)
    内层 .inner: mx-auto + max-w-2xl, 在撑开的宽度中居中
    section:     真正的内容分块

  阻塞策略:
    文本模型缺失时整页替换为 SetupGuide（onboarding 语义），
    不使用遮罩灰化后台，避免展示不可用的 affordance。

  打开 / 新建策略:
    - 动作按钮仍保留在顶部，由 `projectStore.isBusy` 自行禁用，避免重复触发；
    - 下方"最近项目"在打开 / 新建期间替换为 `ProjectOpening`，
      状态来自全局 store，切路由再回来也不会"复活"可点击的 recent；
    - 长任务来自 taskProgressStore，仅作简要告知，详细进度交给专门界面。
-->
<div class="flex w-full flex-col">
  {#if blocking}
    <SetupGuide />
  {:else}
    <div class="mx-auto flex w-full max-w-2xl flex-col gap-10 p-8 md:p-12">
      <div class="flex animate-fade-in flex-col gap-10">
        <!-- <ModelAlerts /> -->

        <section class="flex flex-col items-center gap-6 pt-6">
          <IconSourceCode
            size={40}
            stroke={1.5}
            class="text-muted-foreground/40"
          />
          <div class="space-y-2 text-center">
            <h2 class="text-2xl font-semibold tracking-tight text-foreground">
              欢迎
            </h2>
            <p class="text-sm text-muted-foreground">
              打开已有项目或创建新项目以开始
            </p>
          </div>
          <WelcomeActions />
        </section>

        {#if projectStore.loading}
          <ProjectOpening
            mode={projectStore.loading === "new" ? "new" : "open"}
          />
        {:else}
          <RecentProjects />
        {/if}
      </div>
    </div>
  {/if}
</div>

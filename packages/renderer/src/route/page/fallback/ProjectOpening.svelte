<script lang="ts">
  import {
    taskProgressStore,
    type TaskSnapshot,
  } from "$lib/store/task-progress.svelte";
  import { IconLoader2 } from "@tabler/icons-svelte";
  import Logger from "electron-log/renderer.js";

  type Props = {
    mode: "open" | "new";
  };
  let { mode }: Props = $props();

  // ── 动态提示语 ──────────────────────────────────────────────
  // 长任务期间保持界面"活着"，避免用户误以为卡死。
  const IDLE_TIPS = [
    "正在准备工作区…",
    "正在加载项目配置…",
    "正在检查依赖…",
    "马上就好…",
  ];
  let tipIndex = $state(0);
  $effect(() => {
    const timer = setInterval(() => {
      tipIndex = (tipIndex + 1) % IDLE_TIPS.length;
    }, 2400);
    return () => clearInterval(timer);
  });
  const idleTip = $derived(IDLE_TIPS[tipIndex]);

  // ── 活动任务 ──────────────────────────────────────────────
  // 打开期间主进程会广播 code-runtime / packages / search 等长任务，
  // 它们才是"打开变慢"的真正原因。init() 幂等，防御式调用一次。
  $effect(() => {
    taskProgressStore.init().catch((err) => {
      Logger.debug("[ProjectOpening] taskProgressStore.init() failed", err);
    });
  });

  const activeTasks = $derived(
    taskProgressStore.all.filter(
      (t) => t.status === "pending" || t.status === "running",
    ),
  );
  const hasTasks = $derived(activeTasks.length > 0);

  // 任务过多时只显示前几条，避免刷屏
  const MAX_VISIBLE = 4;
  const visibleTasks = $derived(activeTasks.slice(0, MAX_VISIBLE));
  const overflowCount = $derived(Math.max(0, activeTasks.length - MAX_VISIBLE));

  const RUNTIME_LABELS: Record<string, string> = {
    python: "Python",
    nodejs: "Node.js",
    node: "Node.js",
    deno: "Deno",
    bun: "Bun",
  };

  /**
   * 把 task id / 元数据浓缩成一句小白能看懂的话。
   * 详细进度由专门的任务管理界面负责，这里只负责让用户"心里有数"。
   */
  function describeTask(snap: TaskSnapshot): string {
    // 防御式读取：TaskSnapshot 的人类可读字段在不同版本可能略有差异。
    // 已知 id 前缀优先用自己的中文映射，保证措辞友好一致。
    const meta = snap as unknown as Record<string, unknown>;
    const rawLabel =
      typeof meta.label === "string"
        ? meta.label
        : typeof meta.title === "string"
          ? meta.title
          : typeof meta.message === "string"
            ? meta.message
            : "";
    const label = rawLabel.trim();

    const id = snap.id;
    const colon = id.indexOf(":");
    const prefix = colon >= 0 ? id.slice(0, colon) : id;
    const suffix = colon >= 0 ? id.slice(colon + 1) : "";

    switch (prefix) {
      case "code-runtime": {
        const name = RUNTIME_LABELS[suffix] ?? suffix;
        return name ? `正在准备 ${name} 运行环境` : "正在准备代码运行环境";
      }
      case "packages":
        return "正在安装项目依赖包";
      case "search":
        return "正在建立项目索引";
      default:
        return label || "正在准备运行环境";
    }
  }
</script>

<section
  class="animate-fade-in space-y-4 rounded-2xl border border-border/60 bg-card/40 p-6"
>
  <div class="flex items-center gap-3">
    <div
      class="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10"
    >
      <IconLoader2 class="size-5 animate-spin text-primary" stroke={1.5} />
    </div>
    <div class="flex min-w-0 flex-col">
      <h3 class="text-sm font-semibold text-foreground">
        {mode === "new" ? "正在创建项目" : "正在打开项目"}
      </h3>
      <p class="text-xs text-muted-foreground" aria-live="polite">
        {idleTip}
      </p>
    </div>
  </div>

  {#if hasTasks}
    <div class="space-y-3 rounded-xl bg-muted/40 p-4">
      <div class="space-y-1">
        <p class="text-xs font-medium text-foreground/80">
          首次为此项目准备环境
        </p>
        <p class="text-xs leading-relaxed text-muted-foreground">
          这个 AI 团队需要本机尚未安装的组件，正在自动配置。
          只有首次打开会出现，之后打开会很快。
        </p>
      </div>
      <ul class="space-y-1.5">
        {#each visibleTasks as task (task.id)}
          <li class="flex items-center gap-2 text-xs text-foreground/80">
            <span
              class="size-1.5 shrink-0 animate-pulse rounded-full bg-primary/70"
            ></span>
            <span class="truncate">{describeTask(task)}</span>
          </li>
        {/each}
        {#if overflowCount > 0}
          <li class="pl-3.5 text-xs text-muted-foreground">
            以及另外 {overflowCount} 项任务…
          </li>
        {/if}
      </ul>
    </div>
  {:else}
    <p class="text-xs leading-relaxed text-muted-foreground">
      项目就绪后会自动进入，通常只需几秒。
    </p>
  {/if}
</section>

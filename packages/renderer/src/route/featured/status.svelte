<script lang="ts">
  // ── Tabler Icons ──
  import { location } from "@keenmate/svelte-spa-router";
  import { IconCircleCheck, IconMail } from "@tabler/icons-svelte";
  // ── Stores ──
  import { projectStore } from "$lib/store/project.svelte";
  // ── Sub-views ──
  import DiagnosticsPopover from "$lib/components/diagnostics/DiagnosticsPopover.svelte";
  import StatusBarProject from "$lib/components/diagnostics/StatusBarProject.svelte";
  import { safeApi } from "$lib/utils/api";
  import { onMount } from "svelte";
  import EditorStatusBar from "../page/editor/EditorStatusBar.svelte";
  import FlowStatusBar from "../page/flow/FlowStatusBar.svelte";

  // ═══════════════════════════════════════════════════════════
  // App meta — 软件名 / 版本号 / 作者 / 联系邮箱
  // ═══════════════════════════════════════════════════════════
  const APP_NAME = "Unigen";
  let appVersion = $state<string>("0.0.0");

  const AUTHOR = "masol";
  const AUTHOR_EMAIL = "13501031450@163.com";

  onMount(async () => {
    appVersion = await safeApi().system.version();
  });

  // ═══════════════════════════════════════════════════════════
  // Location → 决定使用哪套状态栏
  // ═══════════════════════════════════════════════════════════
  const currentLocation = $derived(location());

  type StatusCompType = "normal" | "editor" | "flow";

  const statusComp: StatusCompType = $derived.by(() => {
    if (currentLocation.startsWith("/flow/view/")) {
      return "flow";
    }
    return currentLocation.startsWith("/editor/") ? "editor" : "normal";
  });

  const hasProject = $derived(projectStore.path.length > 0);

  // ═══════════════════════════════════════════════════════════
  // Project path — 截断显示,保留尾部关键目录,悬停显示完整路径
  // ═══════════════════════════════════════════════════════════
  const displayPath = $derived.by(() => {
    const p = projectStore.path;
    if (!p) return "";
    // 统一分隔符,取末段作为主展示
    const segments = p.replace(/\\/g, "/").split("/").filter(Boolean);
    if (segments.length <= 2) return p;
    return `…/${segments.slice(-2).join("/")}`;
  });

  // ═══════════════════════════════════════════════════════════
  // Actions — 打开作者邮箱
  // ═══════════════════════════════════════════════════════════
  async function contactAuthor() {
    await safeApi().system.openExternal({
      url: `mailto:${AUTHOR_EMAIL}`,
    });
  }
</script>

<div
  class="flex h-6 shrink-0 items-center justify-between border-t border-border/50 bg-muted/40 px-3 text-xs text-muted-foreground select-none"
>
  {#if statusComp === "editor"}
    <EditorStatusBar />
  {:else if statusComp === "flow"}
    <FlowStatusBar></FlowStatusBar>
  {:else if hasProject}
    <StatusBarProject
      path={projectStore.path}
      {displayPath}
      activityIcon={projectStore.activity?.icon}
      activityStatusText={projectStore.activity?.statusText}
    />
  {:else}
    <!--╭─────────────────────────────────────────────────────╮ -->
    <!-- │ [可抽取子组件 → StatusBarIdle.svelte]               │ -->
    <!-- │ 职责：无项目态 — 左软件名/版本/问题,右作者(可邮件)   │ -->
    <!-- ╰─────────────────────────────────────────────────────╯ -->

    <!-- 左侧：就绪状态 + 软件名 + 版本号 + 持久问题入口 -->
    <div class="flex items-center gap-3">
      <span class="flex items-center gap-1 text-xs text-muted-foreground">
        <IconCircleCheck class="size-3.5" stroke={1.5} />
        <span>就绪</span>
      </span>
      <span class="text-xs font-medium text-foreground">{APP_NAME}</span>
      <span class="text-xs text-muted-foreground">v{appVersion}</span>
      <div class="min-w-0 shrink-0">
        <DiagnosticsPopover />
      </div>
    </div>

    <!-- 右侧：作者(点击发邮件) + Brand -->
    <div class="flex items-center gap-3">
      <button
        title={`联系作者：${AUTHOR_EMAIL}`}
        onclick={contactAuthor}
        class="flex items-center gap-1 text-xs text-muted-foreground transition-all duration-200 hover:text-foreground"
      >
        <IconMail class="size-3.5" stroke={1.5} />
        <span>{AUTHOR}</span>
      </button>
    </div>

    <!-- ╭─── / StatusBarIdle ───╮ -->
  {/if}
</div>

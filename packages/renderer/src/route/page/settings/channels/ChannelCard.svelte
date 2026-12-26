<!-- packages/renderer/src/route/page/settings/channels/ChannelCard.svelte -->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Badge } from "$lib/components/ui/badge";
  import {
    LOGIN_METHOD_LABEL,
    STATUS_ACTION_LABEL,
  } from "$lib/store/channel/channelsCatalog";
  import {
    channelsStore,
    type ChannelItem,
  } from "$lib/store/channel/channelsStore.svelte";
  import { IconLink, IconRefresh } from "@tabler/icons-svelte";
  import { onDestroy } from "svelte";
  import { toast } from "svelte-sonner";
  import AgentDirPicker from "../_shared/AgentDirPicker.svelte";

  let {
    channel,
    onAgentDirCommit,
    onPickProject,
  }: {
    channel: ChannelItem;
    onAgentDirCommit?: (agentDir: string) => void;
    onPickProject?: () => void;
  } = $props();

  const excludePaths = $derived(channelsStore.agentDirsInUse(channel.type));

  // ──────────────────────────────────────────────────────────────────
  // 状态按钮的三种「引导」辅助
  // ──────────────────────────────────────────────────────────────────
  /**
   * 与 `AgentDirPicker` 双向绑定的下拉开关。
   *
   * 用途：点击「未启动」状态按钮时直接把用户目光拉向右侧 —— 不弹
   * 系统目录框，而是展开选择器下拉（recents + 「选择项目…」），登录
   * 一次就形成"以后直接点这里"的心智模型。
   */
  let agentPickerOpen = $state(false);

  /**
   * 「已启动」状态点击后的短暂引导态：
   *   - true：把 `highlightClear=true` 传给 AgentDirPicker，清除按钮
   *     自动放大 + ring + pulse；
   *   - 用户对 AgentDirPicker 做任何响应（onCommit / onPickProject）→ 复位；
   *   - 6s 无响应 → 复位；
   *   - 组件卸载 → 清理定时器。
   *
   * 打开下拉（仅查看而不改值）**不算**响应，保持清除按钮高亮。
   */
  let pendingClear = $state(false);
  let pendingClearTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 「未关联」状态点击时，右侧图标按钮的短暂视觉脉冲。
   *
   * 由于此时 `startLogin` 会同步打开 `ChannelLoginDialog`（fixed 遮罩），
   * 真正的高亮区会被遮罩盖住 —— 但用户关掉对话框后还能看到"刚才那个
   * 点击 = 这个按钮的入口"的痕迹，从而建立心理模型。
   */
  let pulseUnlinkedCTA = $state(false);
  let pulseUnlinkedTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 状态轴（v8/v13 混合）：
   *   - 优先读 `channel.status`（v13 引入），能区分 starting / error；
   *   - 兼容旧快照：`status === 'stopped'` 但 `loggedIn === true` 时兜底
   *     为 running。
   */
  type StateKey = "unlinked" | "idle" | "starting" | "running" | "error";

  const stateKey = $derived.by<StateKey>(() => {
    if (!channel.linked) return "unlinked";
    if (channel.status === "starting") return "starting";
    if (channel.status === "running") return "running";
    if (channel.status === "error") return "error";
    if (channel.loggedIn) return "running";
    return "idle";
  });

  const stateText = $derived.by(() => {
    switch (stateKey) {
      case "unlinked":
        return "未关联";
      case "idle":
        return "未启动";
      case "starting":
        return "启动中";
      case "running":
        return "已启动";
      case "error":
        return "异常";
    }
  });

  const stateIcon = $derived.by(() => {
    switch (stateKey) {
      case "unlinked":
        return "IconCircleDashed";
      case "idle":
        return "IconCircleMinus";
      case "starting":
        return "IconLoader2";
      case "running":
        return "IconCircleCheck";
      case "error":
        return "IconAlertTriangle";
    }
  });

  const stateColor = $derived.by(() => {
    switch (stateKey) {
      case "unlinked":
        return "text-muted-foreground/70";
      case "idle":
        return "text-amber-600 dark:text-amber-400";
      case "starting":
        return "text-blue-600 dark:text-blue-400";
      case "running":
        return "text-green-600 dark:text-green-400";
      case "error":
        return "text-destructive";
    }
  });

  const stateHoverClass = $derived.by(() => {
    switch (stateKey) {
      case "unlinked":
        return "hover:bg-muted";
      case "idle":
        return "hover:bg-amber-50 dark:hover:bg-amber-950/40";
      case "starting":
        return "hover:bg-blue-50 dark:hover:bg-blue-950/40";
      case "running":
        return "hover:bg-green-50 dark:hover:bg-green-950/40";
      case "error":
        return "hover:bg-destructive/10";
    }
  });

  const stateTitle = $derived.by(() => {
    switch (stateKey) {
      case "unlinked":
        return "点击开始关联账号";
      case "idle":
        return "点击展开目标项目选择器";
      case "starting":
        return "频道正在启动中";
      case "running":
        return "点击查看如何停止频道";
      case "error":
        return "点击查看异常提示";
    }
  });

  const stateIsStarting = $derived(stateKey === "starting");

  function startLogin(): void {
    void channelsStore.startLogin(channel.type);
  }

  /**
   * 状态按钮点击：按状态分派「引导路径」。
   *
   *   - unlinked → 直接执行关联 + 从侧面高亮右侧图标按钮（建立连接）
   *   - idle     → 直接展开 AgentDirPicker 下拉（含 recents + 「选择项目…」）
   *   - running  → 提示 + 亮起清除按钮
   *   - starting → toast 告知进度
   *   - error    → toast 告知异常
   */
  function handleStateClick(): void {
    switch (stateKey) {
      case "unlinked":
        startLogin();
        pulseUnlinkedCta();
        break;

      case "idle":
        toggleAgentPicker();
        break;

      case "running":
        handleSuggestClear();
        break;

      case "starting":
        toast.info("频道正在启动中", {
          description: "请稍候，启动完成后状态会自动更新",
        });
        break;

      case "error":
        toast.error("频道启动异常", {
          description: "请重新关联账号，或清除目标项目后重试",
        });
        break;
    }
  }

  /** 打开/关闭 AgentDirPicker 下拉（含「以后直接点这里」的引导 toast）。 */
  function toggleAgentPicker(): void {
    if (!channel.linked) return; // 防御：idle 状态下 linked 一定为 true
    if (agentPickerOpen) {
      agentPickerOpen = false;
      return;
    }
    agentPickerOpen = true;
    toast.info("请选择目标项目", {
      description: "选择后会自动启动。",
    });
  }

  /** 短暂给右侧「关联」图标按钮加脉冲。 */
  function pulseUnlinkedCta(): void {
    pulseUnlinkedCTA = true;
    if (pulseUnlinkedTimer) clearTimeout(pulseUnlinkedTimer);
    pulseUnlinkedTimer = setTimeout(() => {
      pulseUnlinkedCTA = false;
      pulseUnlinkedTimer = null;
    }, 1500);
  }

  function handleSuggestClear(): void {
    // 防御：running 状态理论上 agentDir 非空；万一为空，不误导用户
    // 去点一个不可见的清除按钮。
    if (channel.agentDir.trim() === "") {
      toast.info("频道正在运行中", {
        description: "如需停止，请重新关联账号或切换项目",
      });
      return;
    }

    if (pendingClear) return; // 已在引导态，避免重复 toast
    pendingClear = true;
    toast.info("点击「清除」按钮清除项目", {
      description: "清除后将自动停止",
    });
    if (pendingClearTimer) clearTimeout(pendingClearTimer);
    pendingClearTimer = setTimeout(() => {
      pendingClear = false;
      pendingClearTimer = null;
    }, 6000);
  }

  function clearPending(): void {
    pendingClear = false;
    if (pendingClearTimer) {
      clearTimeout(pendingClearTimer);
      pendingClearTimer = null;
    }
  }

  function handleAgentDirCommit(dir: string): void {
    if (pendingClear) clearPending();
    onAgentDirCommit?.(dir);
  }

  function handleAgentDirPickProject(): void {
    if (pendingClear) clearPending();
    onPickProject?.();
  }

  onDestroy(() => {
    clearPending();
    if (pulseUnlinkedTimer) {
      clearTimeout(pulseUnlinkedTimer);
      pulseUnlinkedTimer = null;
    }
  });
</script>

<div
  class={[
    "group relative rounded-xl ring-1 transition-all duration-200",
    channel.linked
      ? "bg-card ring-border/50 shadow-sm hover:shadow-md"
      : "bg-card/60 ring-border/30",
  ]}
>
  <div class="flex items-center gap-4 px-5 py-4">
    <div class="flex min-w-0 flex-1 items-center gap-3">
      <div
        class={[
          "flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors duration-200",
          channel.linked ? "bg-primary/10" : "bg-muted",
        ]}
      >
        <RuntimeIcon
          name={channel.icon}
          size={20}
          stroke={1.5}
          class={channel.linked ? "text-primary" : "text-muted-foreground/50"}
        />
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <span
            class={[
              "min-w-0 truncate text-base font-medium transition-colors duration-200",
              !channel.linked && "opacity-60",
            ]}
          >
            {channel.name}
          </span>

          <Badge
            variant="secondary"
            class="shrink-0 rounded-md text-[11px] font-normal"
          >
            {LOGIN_METHOD_LABEL[channel.loginMethod]}
          </Badge>

          <!-- 状态轴：可点击，按状态做「引导」——不直接替代右侧动作 -->
          <button
            type="button"
            onclick={handleStateClick}
            class={[
              "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] leading-none transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
              stateColor,
              stateHoverClass,
              stateIsStarting && "cursor-progress",
            ]}
            title={stateTitle}
            aria-label={stateTitle}
          >
            <RuntimeIcon
              name={stateIcon}
              size={12}
              stroke={2}
              class={stateIsStarting ? "animate-spin" : ""}
            />
            <span class="inline-block min-w-12 text-left">{stateText}</span>
          </button>

          {#if channel.linked}
            <button
              type="button"
              class="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
              onclick={startLogin}
              title={STATUS_ACTION_LABEL.linked}
              aria-label={STATUS_ACTION_LABEL.linked}
            >
              <IconRefresh size={12} stroke={1.5} />
              {STATUS_ACTION_LABEL.linked}
            </button>
          {/if}
        </div>

        <p class="truncate text-xs text-muted-foreground">
          {channel.description}
        </p>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-3">
      {#if channel.linked}
        <AgentDirPicker
          value={channel.agentDir}
          {excludePaths}
          bind:open={agentPickerOpen}
          highlightClear={pendingClear}
          onCommit={(v) => handleAgentDirCommit(v)}
          onPickProject={handleAgentDirPickProject}
        />
      {:else}
        <button
          type="button"
          class={[
            "flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm transition-all duration-200 hover:bg-primary/90 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background active:scale-95",
            pulseUnlinkedCTA
              ? "animate-pulse scale-110 ring-4 ring-primary/50 ring-offset-2 ring-offset-background"
              : "ring-1 ring-primary/30",
          ]}
          onclick={startLogin}
          title={STATUS_ACTION_LABEL.unlinked}
          aria-label={STATUS_ACTION_LABEL.unlinked}
        >
          <IconLink size={18} stroke={2} />
        </button>
      {/if}
    </div>
  </div>
</div>

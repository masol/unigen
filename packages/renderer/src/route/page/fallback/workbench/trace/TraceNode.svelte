<!-- packages/renderer/src/route/page/fallback/workbench/trace/TraceNode.svelte -->
<!-- 单个 trace 节点 · 显示真实动态内容 -->
<script lang="ts" module>
  import {
    formatTokens,
    readUsage,
    type UsageView,
  } from "$lib/store/local/msg/usage";

  /**
   * 将 usage 转成多行文本，作为原生 title。
   *
   * 为什么不使用 bits-ui Tooltip：
   *   1. 本行可能被 Trace.CollapsibleTrigger（button）包裹，使用
   *      Tooltip.Trigger 的默认渲染会产生非法的按钮嵌套；
   *      走 `child` snippet 把 props 展开到 span 上又会引入
   *      "InvalidCharacterError: '=' is not a valid attribute name"，
   *      该错误会打断 Svelte 5 的 effect flush，使整个工作台卡在同步态。
   *   2. 原生 title 由浏览器绘制，无运行时依赖，零风险。
   *
   * 说明：
   *   - usage 数据解析已抽到 `$lib/store/local/msg/usage`，此处只负责
   *     把数值组织成中文多行文案（UI 专属），刻意不进入 store 层。
   */
  function buildUsageTooltip(view: UsageView): string {
    const lines: string[] = [];
    if (view.total != null) {
      lines.push(`总计: ${view.total.toLocaleString()} tok`);
    }
    const push = (label: string, value?: number, indent = false) => {
      if (value == null) return;
      lines.push(`${indent ? "  " : ""}${label}: ${value.toLocaleString()}`);
    };
    if (
      view.input != null ||
      view.noCache != null ||
      view.cacheRead != null ||
      view.cacheWrite != null
    ) {
      lines.push("输入:");
      push("总计", view.input, true);
      push("无缓存", view.noCache, true);
      push("缓存读取", view.cacheRead, true);
      push("缓存写入", view.cacheWrite, true);
    }
    if (view.output != null || view.text != null || view.reasoning != null) {
      lines.push("输出:");
      push("总计", view.output, true);
      push("正文", view.text, true);
      push("推理", view.reasoning, true);
    }
    return lines.join("\n");
  }

  /**
   * 上下文占用环的分级与配色。
   *
   * 颜色全部走 CSS 变量（`currentColor` 交给调用点注入），这样能自动适配
   * light/dark；不使用裸 hex，避免深浅模式对比失衡。
   *
   * - ratio < RATIO_WARN  : 绿（emerald）
   * - RATIO_WARN ≤ r < RATIO_DANGER : 黄（amber）
   * - ratio ≥ RATIO_DANGER : 红（red）
   *
   * 阈值 0.5 / 0.8 是容量类 UI 的通用隐喻（磁盘、内存、配额），
   * 用户容易形成"黄了要留意、红了要收手"的直觉。
   */
  const RATIO_WARN = 0.5;
  const RATIO_DANGER = 0.8;

  const COLOR_GREEN = "hsl(142 71% 45%)"; // emerald-500
  const COLOR_YELLOW = "hsl(38 92% 50%)"; // amber-500
  const COLOR_RED = "hsl(0 84% 60%)"; // red-500
  /** 已结束（或历史回放）：弧与数字都灰化，表示"数据已冻结"。 */
  const COLOR_MUTED = "hsl(var(--muted-foreground) / 0.7)";
  /** 空态（无数据）：更淡的灰，仅画出容器边界，"我在这里但没有值"。 */
  const COLOR_MUTED_EMPTY = "hsl(var(--muted-foreground) / 0.3)";

  function ratioColor(ratio: number): string {
    if (ratio >= RATIO_DANGER) return COLOR_RED;
    if (ratio >= RATIO_WARN) return COLOR_YELLOW;
    return COLOR_GREEN;
  }

  function statusOf(ratio: number): string {
    if (ratio >= RATIO_DANGER) return "接近上限";
    if (ratio >= RATIO_WARN) return "偏高";
    return "正常";
  }

  /**
   * 组装 title。设计原则：
   *   1. 第一行永远回答"这个图标干嘛的"（小白用户最需要）。
   *   2. 第二行回答"现在什么状态"（数值+状态词）。
   *   3. 第三行是补充（tok 用量 / 上限），供进阶用户。
   *
   * 短句、加粗关键口语、避免堆砌术语。
   */
  function buildRingTitle(p: {
    live: boolean;
    hasData: boolean;
    ratio: number;
    total?: number;
    limit?: number;
  }): string {
    if (!p.hasData) {
      if (p.live) {
        return "上下文占用：等待首次模型返回…\n模型刚开始响应，稍候会显示占用比例。";
      }
      return "上下文占用：这是运行期数据\n任务已结束，不再展示。";
    }

    const pct = (p.ratio * 100).toFixed(1);
    if (p.live) {
      const lines = [`上下文占用：${pct}%（${statusOf(p.ratio)}）`];
      if (p.total != null && p.limit != null) {
        lines.push(
          `用量 ${p.total.toLocaleString()} / ${p.limit.toLocaleString()} tok`,
        );
      }
      if (p.ratio >= RATIO_DANGER) {
        lines.push("超过 80%，可能触发自动压缩。");
      } else if (p.ratio >= RATIO_WARN) {
        lines.push("超过 50%，留意上下文增长。");
      }
      return lines.join("\n");
    }

    const lines = [
      `上下文占用：${pct}%（最后一步）`,
      "任务已结束，此数值不再变化。",
    ];
    if (p.total != null && p.limit != null) {
      lines.push(
        `用量 ${p.total.toLocaleString()} / ${p.limit.toLocaleString()} tok`,
      );
    }
    return lines.join("\n");
  }
</script>

<script lang="ts">
  import MarkdownView from "$lib/components/markdown/Message.svelte";
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { CircularProgress } from "$lib/components/ui/circular-progress";
  import * as Trace from "$lib/components/ui/trace";
  import { hasTraceChildren } from "$lib/store/local/chat.guards";
  import type { TraceNode } from "$lib/store/local/chat.types";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { searchStore } from "$lib/store/local/search.svelte";
  import {
    IconAlertTriangle,
    IconArrowUpRight,
    IconBrain,
    IconCheck,
    IconCircleDashed,
    IconLink,
    IconLoader2,
    IconMessageForward,
    IconRobot,
    IconTool,
  } from "@tabler/icons-svelte";
  import Logger from "electron-log/renderer.js";
  import { cubicOut } from "svelte/easing";
  import { tweened } from "svelte/motion";
  import { slide } from "svelte/transition";
  import { openInterjectDialog } from "../interject.launcher";
  import Self from "./TraceNode.svelte";

  let {
    node,
    depth = 1,
    autoExpand = false,
  }: {
    node: TraceNode;
    depth?: number;
    autoExpand?: boolean;
  } = $props();

  // streaming：后端是否仍在推送该节点。
  // streaming === false 时强制视作已终止——即使 node.status 残留 "running"，
  // 也不再视为运行中（否则中断后 spinner 会一直转、shimmer 一直闪）。
  let streaming = $derived(node.streaming === true);

  // isRunning：真实运行中 = 状态为 running 且后端仍在推送。
  let isRunning = $derived(node.status === "running" && streaming);

  let traceStatus = $derived<"running" | "error" | "pending" | undefined>(
    isRunning
      ? "running"
      : node.status === "error"
        ? "error"
        : node.status === "pending"
          ? "pending"
          : undefined,
  );

  let descriptionText = $derived(node.description);

  let hasDetail = $derived(
    node.detail !== undefined && node.detail !== null && node.detail.length > 0,
  );

  // 修复类型错误：直接在判断中使用守卫，避免 $derived 类型收窄失效
  let children = $derived.by(() => {
    if (!hasTraceChildren(node)) return [];
    const list = node.children;
    return Array.isArray(list) ? list : [];
  });

  let hasChildren = $derived(children.length > 0);

  let expandable = $derived(hasDetail || hasChildren);

  let showDepthBadge = $derived(depth >= 3);

  /**
   * 自动展开策略（主流 Agent 模式）：
   * - 默认折叠；
   * - 仅当外部允许自动展开（autoExpand === true，即消息处于思考阶段且尚未输出正文）
   *   且该节点有子节点时，才自动展开，以显示 trace 骨架；
   * - 子节点自身同样受 autoExpand 门控，但一旦消息开始输出正文或思考结束，
   *   autoExpand 变为 false，未被用户手动操作过的节点将全部收起；
   * - 用户显式操作（userOpen）优先于自动策略；
   * - **搜索命中路径（searchForcedOpen）**：搜索导航到该节点或其后代时，
   *   由 searchStore.expandTracePath 把本节点（及祖先链）加入 expandedTraceNodes。
   *   此标志参与 open 计算，但 userOpen 仍然优先 —— 用户手动折叠过的节点
   *   不会被 search 强制再次展开（尊重用户意图）。
   *
   * 优先级：userOpen ?? (autoOpen || searchForcedOpen)
   *   · userOpen 为 undefined → 用 autoOpen / searchForcedOpen；
   *   · userOpen 为 false     → 用户已手动折叠，搜索不覆盖；
   *   · userOpen 为 true      → 用户已手动展开，保持。
   */
  let userOpen = $state<boolean | undefined>(undefined);
  let autoOpen = $derived(autoExpand && hasChildren);
  let searchForcedOpen = $derived(
    searchStore.expandedTraceNodes[node.id] === true,
  );
  let open = $derived(userOpen ?? (autoOpen || searchForcedOpen));

  // ── Usage（模型累计用量 · 徽章）──────────────────────────────
  // 协议：agent 节点结束时由 trace.end.patch.usage 下发；
  // 历史回放时由 TraceNode.usage 携带（服务端 traces.usage 列）。
  // 运行期由 msg/stream.ts 把 message.usage 事件累加到 node.usage。
  // 仅 agent 节点展示，避免工具/推理/步骤节点出现空占位。
  let usage = $derived(node.kind === "agent" ? readUsage(node.usage) : null);

  // ── 上下文占用模拟量表（circular-progress · 按需渲染）────────────
  //
  // 语义边界（务必读）：
  //   · usageBadge（上面的徽章）=「累计花费」= 整个 agent 生命周期内产生的
  //     token 总量，任务结束后仍会保留。
  //   · 本环 =「上下文窗口当前占用」= 最近一次 step 的 totalTokens / contextLimit。
  //     每 step 的 inputTokens 已含历史，所以这是"此刻占用多少"的精确度量，
  //     也是 contextLimit 的唯一合法分母。
  //
  // 数据来源：
  //   运行期：messageStore.agentLiveUsage[node.id]（由 msg/stream.ts 在
  //          message.usage 事件里写入，带 contextLimit）。
  //   DB 回放：现行服务端不持久化 contextLimit，仅持久化「累计 usage」。
  //
  // 渲染策略：
  //   - 运行中（未收到首次 usage）→ 展示「等待」占位环（即将有数据，占位有意义）；
  //   - 运行中或已结束，但有 live 数据 → 展示彩色/冻结环；
  //   - 已结束且无 live 数据（历史回放）→ 不渲染环（无法传达任何信息）。

  let liveEntry = $derived(messageStore.agentLiveUsage[node.id]);
  let liveLastUsage = $derived(liveEntry?.lastUsage);
  let liveContextLimit = $derived(liveEntry?.contextLimit);

  /**
   * 从 ModelUsage 中推导「该 step 的 totalTokens」。
   * 少数 provider 不返回 totalTokens 时退回 input+output，与服务端一致。
   */
  function stepTotal(u: typeof liveLastUsage): number | undefined {
    if (!u) return undefined;
    if (typeof u.totalTokens === "number" && u.totalTokens >= 0) {
      return u.totalTokens;
    }
    const i = typeof u.inputTokens === "number" ? u.inputTokens : 0;
    const o = typeof u.outputTokens === "number" ? u.outputTokens : 0;
    return i + o > 0 ? i + o : undefined;
  }

  /**
   * "结束"以 status 是否处于 running/pending 为准，
   * 而非 streaming —— trace.end 会同时置 streaming=false，
   * 但 status 是最终落定值，语义更硬。
   */
  let isConcluded = $derived(
    node.status !== "running" && node.status !== "pending",
  );

  /**
   * 是否渲染上下文占用环。
   *
   * 判断依据（与 ring 的语义严格绑定）：
   *   - 存在 live 数据（lastUsage + contextLimit）→ 展示；
   *   - 否则，若仍在运行中 → 展示（明确的"即将有数据"占位）；
   *   - 否则（已结束且无 live 数据，即历史回放）→ 不展示。
   *
   * 为什么"已结束 + 无数据"不展示：
   *   - 该场景几乎专属于历史回放（服务端不持久化 contextLimit），
   *     灰点空环 + `·` 不传达任何可操作信息，只占用视觉空间；
   *   - 而"运行中 + 无数据"仍展示，因为那是"即将有数据"，占位有意义。
   */
  let showUsageRing = $derived(
    (liveLastUsage != null &&
      liveContextLimit != null &&
      liveContextLimit > 0) ||
      !isConcluded,
  );

  type RingState = {
    /** 环的填充百分比（0-100）。 */
    value: number;
    /** 环 + 数字颜色。 */
    color: string;
    /** 中央显示的文本：数字（int）或占位符 "·"。 */
    label: string;
    /** label 是真实值还是占位符（决定字号与淡度）。 */
    hasValue: boolean;
    /** 原生 title。 */
    title: string;
    /** 是否运行期（用于决定是否开启微动画）。 */
    live: boolean;
  };

  /**
   * 环的视觉状态（全函数）。
   *
   * 注意：「已结束 + 无数据」的兜底分支在代码里保留但不会渲染 ——
   * 该状态由 showUsageRing 过滤。保留它是为了让 ring 覆盖所有输入组合，
   * 避免将来调策略（例如服务端改为持久化 contextLimit）时需要两处同改。
   */
  let ring: RingState = $derived.by<RingState>(() => {
    if (node.kind !== "agent") {
      return {
        value: 0,
        color: COLOR_MUTED_EMPTY,
        label: "·",
        hasValue: false,
        title: "",
        live: false,
      };
    }

    const total = stepTotal(liveLastUsage);
    const limit =
      liveContextLimit && liveContextLimit > 0 ? liveContextLimit : undefined;
    const hasData = total != null && limit != null;
    const ratio = hasData ? Math.min(1, total! / limit!) : 0;
    const pctInt = hasData ? Math.round(ratio * 100) : 0;

    if (!isConcluded) {
      // 运行中 · 等待首次数据
      if (!hasData) {
        return {
          value: 0,
          color: COLOR_MUTED,
          label: "·",
          hasValue: false,
          title: buildRingTitle({ live: true, hasData: false, ratio: 0 }),
          live: true,
        };
      }
      // 运行中 · 有数据 · 绿/黄/红
      return {
        value: ratio * 100,
        color: ratioColor(ratio),
        label: String(pctInt),
        hasValue: true,
        title: buildRingTitle({
          live: true,
          hasData: true,
          ratio,
          total,
          limit,
        }),
        live: true,
      };
    }

    // 已结束 · 无数据（当前不会渲染：见 showUsageRing）
    if (!hasData) {
      return {
        value: 0,
        color: COLOR_MUTED_EMPTY,
        label: "·",
        hasValue: false,
        title: buildRingTitle({ live: false, hasData: false, ratio: 0 }),
        live: false,
      };
    }
    // 已结束 · 有数据（灰化冻结）
    return {
      value: ratio * 100,
      color: COLOR_MUTED,
      label: String(pctInt),
      hasValue: true,
      title: buildRingTitle({
        live: false,
        hasData: true,
        ratio,
        total,
        limit,
      }),
      live: false,
    };
  });

  /**
   * 环填充动画值：等待首次数据 → 0；之后平滑跟随 ring.value。
   *
   * 用 tweened(..., { duration: 600, easing: cubicOut })：
   *   - 600ms 在"能感知变化"与"不拖泥带水"之间取平衡；
   *   - cubicOut 起步快、收尾稳，符合"数据到了，环跟着补齐"的直觉；
   *   - 结束后冻结为灰环时 value 已收敛，不会跳变。
   *
   * 初始化 0：无论首帧是"等待"还是"有数据"（历史回放），
   * 首帧都先画一个空环，再过渡到目标值——视觉上永远先看到容器边界。
   */
  let ringValue = tweened(0, { duration: 600, easing: cubicOut });

  $effect(() => {
    // 相同值不会重复触发动画（tweened 内部有相等短路）；
    // 该操作幂等，重复调用安全。
    void ringValue.set(ring.value);
  });

  let animatedValue = $derived($ringValue);

  /**
   * 数字淡入触发的 key：只要 label 变化就重放一次 80ms 微淡入。
   *
   * 为什么不给数字做逐帧数值动画：
   *   - 12→18→24→31→38→45→52→59→67 的一路跳，对 trace 区域太吵；
   *   - 使用 CSS transition 每次值变化淡入重绘，视觉重量极小但仍有反馈。
   *
   * Svelte 的 {#key} 机制：key 变化时销毁旧节点、挂载新节点，
   * 配合 `animation: label-fade 80ms` 会重播一次动画。
   */
  let labelKey = $derived(`${ring.label}:${ring.live ? "live" : "static"}`);

  let canInterject = $derived(node.kind === "agent" && isRunning);

  function handleInterject(event: MouseEvent) {
    // 事件来自放在 Trace.Line 左侧的小按钮；阻止冒泡，避免触发展开/折叠。
    event.stopPropagation();
    void openInterjectDialog(node.id);
  }

  /**
   * detail 内部渲染 markdown 的局部兜底。
   *
   * 背景：markdown 渲染器内部会用到很多第三方插件，若某个插件依赖浏览器
   * 私有 API 或者对某段脏 text 抛出（例如 setAttribute 收到非法属性名），
   * 冒出的错误如果落在 svelte:boundary 之外会打断 Svelte 的 effect flush。
   *
   * 只在 detail 子树上兜底 —— trace 行本身的 title / icon / usageBadge 仍
   * 照常显示，避免整行消失。
   */
  function onDetailMarkdownError(err: unknown): void {
    Logger.error("[TraceNode] detail markdown render failed:", err, {
      nodeId: node.id,
      kind: node.kind,
    });
  }

  function onChildError(err: unknown, childId: string): void {
    Logger.error("[TraceNode] child node render failed:", err, {
      parentId: node.id,
      childId,
    });
  }

  function errorText(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === "string") return err;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
</script>

{#snippet leadingIcon()}
  {#if isRunning}
    <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
  {:else if node.status === "error"}
    <IconAlertTriangle size={16} stroke={1.5} />
  {:else if node.status === "pending"}
    <IconCircleDashed size={16} stroke={1.5} />
  {:else if node.status === "success"}
    <IconCheck size={16} stroke={1.5} />
  {:else if node.kind === "agent"}
    <IconRobot size={16} stroke={1.5} />
  {:else if node.kind === "reasoning"}
    <IconBrain size={16} stroke={1.5} />
  {:else if node.kind === "tool"}
    <IconTool size={16} stroke={1.5} />
  {:else if node.kind === "source"}
    <IconLink size={16} stroke={1.5} />
  {:else if node.kind === "step" && node.icon}
    <RuntimeIcon name={node.icon} size={16} stroke={1.5} />
  {:else}
    <IconCircleDashed size={16} stroke={1.5} />
  {/if}
{/snippet}

{#snippet depthBadge()}
  <span
    class="ml-1 shrink-0 rounded-md border border-border/50 bg-muted/40 px-1.5 py-px font-mono text-xs text-muted-foreground"
    title={`嵌套层级 L${depth - 1}`}
  >
    L{depth - 1}
  </span>
{/snippet}

{#snippet usageBadge(view: UsageView)}
  {#if view.total != null}
    <span
      title={buildUsageTooltip(view)}
      class="ml-1 shrink-0 cursor-help rounded-md border border-border/50 bg-muted/30 px-1.5 py-px font-mono text-xs text-muted-foreground tabular-nums transition-colors hover:border-border hover:text-foreground"
    >
      {formatTokens(view.total)} tok
    </span>
  {/if}
{/snippet}

{#snippet usageRing()}
  <!--
    固定尺寸 + shrink-0 + 显式 min-w：环是一个稳定的"槽位"，
    无论内部是空态 / 彩变 / 灰冻结，宽度恒定，不会推挤右侧 badge 或标题。

    外层 span 承接原生 title（hover 直接看提示，不必点开）。
    cursor-help 是刻意的语义信号：这个位置值得悬停。

    出场时机由上层 showUsageRing 决定；本 snippet 自身不管"该不该显示"，
    只负责"一旦显示就正确渲染"。
  -->
  <span
    class="ml-1 inline-flex size-5 shrink-0 cursor-help items-center justify-center"
    title={ring.title}
    aria-label={ring.title.split("\n")[0]}
  >
    <CircularProgress
      value={animatedValue}
      size={20}
      thickness={2.5}
      color={ring.color}
      ariaLabel={ring.title.split("\n")[0]}
    >
      <!--
        中央数字/占位符：
        - 有值：9px、tabular-nums（避免数字宽度变化导致居中抖动）、
          font-semibold 但 opacity 略降 —— 与环同色，形成"一个整体"的视觉
          语言，不抢主内容；
        - 占位 "·"：同样是 9px，opacity 更低、字重更轻 —— 只作为"这里没值"的
          视觉暗示，不让用户误读为 "0%"；
        - 每次 label 变化重播一次 80ms 微淡入（见 labelKey / 样式 label-fade），
          克制反馈的同时保留"值刷新了"的可感知性。
      -->
      <span
        class="pointer-events-none select-none text-[9px] leading-none tabular-nums transition-opacity"
        class:font-semibold={ring.hasValue}
        class:font-normal={!ring.hasValue}
        class:opacity-90={ring.hasValue}
        class:opacity-50={!ring.hasValue}
        style:color={ring.color}
      >
        {#key labelKey}
          <span class="inline-block animate-label-fade">
            {ring.label}
          </span>
        {/key}
      </span>
    </CircularProgress>
  </span>
{/snippet}

{#snippet line()}
  <Trace.Line status={traceStatus}>
    <Trace.Icon>
      {@render leadingIcon()}
    </Trace.Icon>

    {#if canInterject}
      <button
        type="button"
        onclick={handleInterject}
        title="向该 Agent 插话（会带来额外费用）"
        aria-label="向该 Agent 插话"
        class="ml-1 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-amber-500/10 hover:text-amber-600 active:scale-90"
      >
        <IconMessageForward size={12} stroke={2} />
      </button>
    {/if}

    <Trace.Title>{node.title}</Trace.Title>

    {#if node.kind === "agent" && node.agent}
      <!--/*
        去重：服务端下发的子 agent 节点里 node.title 常等于 node.agent.name
        （title 被直接设为 agent 名以便黑体展示），此前两处各渲染一次，
        造成"黑体 + 淡色"两份完全相同的名字。
        修复：以 Title 为权威展示位；Description 仅在 name 与 title 不同
        时才再次展示 name，剩余槽位由 model / description 填充。
      */}-->
      {@const descriptionItems: Array<{ text: string; mono: boolean }> = [
        ...(node.agent.name && node.agent.name !== node.title
          ? [{ text: node.agent.name, mono: false }]
          : []),
        ...(node.agent.model
          ? [{ text: node.agent.model, mono: true }]
          : []),
        ...(descriptionText
          ? [{ text: descriptionText, mono: false }]
          : []),
      ]}
      {#if descriptionItems.length > 0}
        <Trace.Description>
          {#each descriptionItems as it, i (i)}
            {#if i > 0}
              <span class="mx-1 text-border">·</span>
            {/if}
            <span class={it.mono ? "font-mono" : ""}>{it.text}</span>
          {/each}
        </Trace.Description>
      {/if}
      {#if showUsageRing}
        {@render usageRing()}
      {/if}
      {#if usage}
        {@render usageBadge(usage)}
      {/if}
    {:else if descriptionText}
      <Trace.Description>{descriptionText}</Trace.Description>
    {/if}

    {#if showDepthBadge}
      {@render depthBadge()}
    {/if}

    {#if node.kind === "source"}
      <Trace.Icon>
        <IconArrowUpRight size={14} stroke={1.5} />
      </Trace.Icon>
    {/if}
  </Trace.Line>
{/snippet}

{#snippet detailContent()}
  {#if hasDetail}
    <!--
      data-search-trace-detail：
        advanced-mark.js 高亮的 DOM 锚点（当 searchStore.includeTraces=true 时，
        searchHighlight action 会在 [data-search-trace-detail] 容器上 mark）。

        该属性必须落在**包裹 boundary 的外层 div**上：
          · svelte:boundary 不产生 DOM wrapper；
          · 正常渲染 → 容器内是 MarkdownView 输出，advanced-mark 遍历其文本节点；
          · fallback（<pre>）→ 同样是容器后代，仍可 mark。
        这样"命中 detail"就始终有 DOM 可挂。
    -->
    <div class="mt-1" data-search-trace-detail data-trace-node-id={node.id}>
      <!--
        局部 boundary：detail 内 markdown 渲染失败时降级为 <pre> 纯文本 ——
        思考过程原文依然可读。
      -->
      <svelte:boundary onerror={onDetailMarkdownError}>
        <MarkdownView message={{ content: node.detail ?? "" }} {streaming} />
        {#snippet failed(error)}
          <div class="space-y-1">
            <p class="text-xs text-destructive">
              思考内容渲染失败（已降级为纯文本）：{errorText(error)}
            </p>
            <pre
              class="whitespace-pre-wrap wrap-break-word font-mono text-xs leading-relaxed text-muted-foreground">{node.detail ??
                ""}</pre>
          </div>
        {/snippet}
      </svelte:boundary>
    </div>
  {/if}
  {#if hasChildren}
    <div
      class:mt-2={hasDetail}
      class:mt-1={!hasDetail}
      class="flex flex-col gap-1"
    >
      {#each children as child (child.id)}
        <!--
          每个子节点独立 boundary：某个子节点的渲染失败（比如它的某段
          detail 或某张图片）不应连带拖垮兄弟节点。失败时渲染一行降级提示，
          其余子节点照常显示。
        -->
        <svelte:boundary onerror={(err) => onChildError(err, child.id)}>
          <Self node={child} depth={depth + 1} {autoExpand} />
          {#snippet failed(error)}
            <div
              class="rounded-md border border-border/40 bg-muted/20 px-2 py-1 text-xs text-muted-foreground"
            >
              子节点 [{child.id}] 渲染失败：{errorText(error)}
            </div>
          {/snippet}
        </svelte:boundary>
      {/each}
    </div>
  {/if}
{/snippet}

{#if expandable}
  <Trace.Collapsible {open} onOpenChange={(v) => (userOpen = v)}>
    <Trace.CollapsibleTrigger>
      {@render line()}
    </Trace.CollapsibleTrigger>
    {#if open}
      <!--
        保持原生 slide 的开合行为（原代码选择绕开 bits-ui 的 height 动画，
        这里不改变这一决策）；仅在外层承载 overflow-hidden 以裁剪动画，
        内层复刻 trace-collapsible-content 的竖线布局：
        - ml-[calc(--spacing(2)_-_1px)]：竖线落在 trigger 图标中心正下方
        - pl-4 / pr-1：内容与竖线之间保持呼吸感
        - mt-2.5 / mb-1：与 trigger 之间、与下一个兄弟节点之间留白
      -->
      <div
        class="overflow-hidden"
        transition:slide={{ duration: 200, easing: cubicOut }}
      >
        <div
          class="ml-[calc(--spacing(2)-1px)] mt-2.5 mb-1 min-w-0 border-l pr-1 pl-4 leading-relaxed wrap-break-word text-muted-foreground"
        >
          {@render detailContent()}
        </div>
      </div>
    {/if}
  </Trace.Collapsible>
{:else if node.kind === "source"}
  <a href={node.url} target="_blank" rel="noreferrer">
    {@render line()}
  </a>
{:else}
  {@render line()}
{/if}

<style>
  /*
    数字微淡入：80ms、opacity 0.4 → 1、scale 0.96 → 1。
    这是一个极轻的"值刷新了"反馈：
      - 时长 < 100ms，肉眼感知为"一闪"，而不是"动画"；
      - 无位移、无颜色变化，不抢主内容的视觉焦点；
      - 用户扫视 trace 区时仍能识别"哪个 agent 刚刷新了占用"。
   */
  .animate-label-fade {
    animation: label-fade 80ms ease-out;
  }

  @keyframes label-fade {
    from {
      opacity: 0.4;
      transform: scale(0.96);
    }
    to {
      opacity: 1;
      transform: scale(1);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .animate-label-fade {
      animation: none;
    }
  }
</style>

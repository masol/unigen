<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/PermissionPicker.svelte -->
<!--
  权限选择器 · 四级权限 · 前三级静默切换 · 第四级（全部权限）需确认

  真源：messageStore.approval（项目级，随项目切换在 project:loaded 时自动刷新、
  project:closed 时回落 default；持久化由 messageStore.setApproval 完成）。

  本组件只负责：
    - 展示当前权限（含 loading / saving 反馈）；
    - 收集用户选择并转交 messageStore.setApproval；
    - 第四级"全部权限"的风险二次确认流程（UI 语义层）。

  权限定义与后端 PERMITTYPE 枚举对齐（APPROVAL_IDS 见 store 层）；
  本文件的 PERMISSION_META 通过 Record<ApprovalId, ...> 强制补齐任意 id 对应的
  label / description / icon / color —— 新增级别时缺条目由编译期兜底。
-->
<script lang="ts">
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { APPROVAL_IDS, type ApprovalId } from "$lib/store/local/msg/approval";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import {
    IconAlertTriangle,
    IconCheck,
    IconCircle,
    IconCode,
    IconLock,
    IconSettings,
  } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";

  /**
   * 各级别的 UI 元数据。
   * 用 Record<ApprovalId, ...> 强制完整性 —— 以后在 APPROVAL_IDS 里加新级别时，
   * 若忘在本表补条目，会有编译期 TS 错误。
   */
  const PERMISSION_META: Record<
    ApprovalId,
    {
      label: string;
      description: string;
      icon: typeof IconLock;
      color: string;
    }
  > = {
    default: {
      label: "默认权限",
      description: "仅允许 AI 写入项目路径（可读取全部路径）",
      icon: IconLock,
      color: "text-muted-foreground",
    },
    config: {
      label: "配置权限",
      description: "包含默认权限，并允许 AI 自行配置 unigen",
      icon: IconSettings,
      color: "text-primary",
    },
    code: {
      label: "代码权限",
      description: "包含配置权限，并允许 AI 自行创建并执行代码",
      icon: IconCode,
      color: "text-amber-500",
    },
    all: {
      label: "全部权限",
      description: "放行 AI 的全部要求，存在安全风险",
      icon: IconAlertTriangle,
      color: "text-destructive",
    },
  };

  /** 供模板遍历的展示列表：id 顺序由 APPROVAL_IDS 统一控制。 */
  const PERMISSION_LEVELS = APPROVAL_IDS.map((id) => ({
    id,
    ...PERMISSION_META[id],
  }));

  let {
    disabled = false,
  }: {
    disabled?: boolean;
  } = $props();

  let open = $state(false);
  let container = $state<HTMLDivElement>();
  let saving = $state(false);

  /** 真源：由 messageStore 持有，组件只读。 */
  let permission = $derived(messageStore.approval);

  /** project:loaded 期间为 true（切项目后短暂加载中）。 */
  let loading = $derived(messageStore.approvalLoading);

  /** 当前权限对应的展示元数据（含 id）。 */
  let current = $derived({
    id: permission,
    ...PERMISSION_META[permission],
  });

  /** 任何"不可交互"信号：外部 disabled / 数据加载中 / 正在保存。 */
  let isDisabled = $derived(disabled || loading || saving);

  /** 第四级时按钮 hover 使用危险色，其余使用普通强调色。 */
  let buttonHoverClass = $derived(
    permission === "all"
      ? "hover:bg-destructive/10 hover:text-destructive"
      : "hover:bg-accent hover:text-foreground",
  );

  let buttonTitle = $derived(
    loading
      ? "权限：加载中…"
      : saving
        ? "权限：保存中…"
        : `权限：${current.label}`,
  );

  // disabled / loading / saving 时立即收起菜单
  $effect(() => {
    if (isDisabled) open = false;
  });

  // 外部点击关闭
  $effect(() => {
    if (!open) return;
    if (typeof document === "undefined") return;

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!container || !target) return;
      if (container.contains(target)) return;
      open = false;
    };

    const timer = window.setTimeout(() => {
      document.addEventListener("mousedown", onPointerDown);
    }, 0);

    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onPointerDown);
    };
  });

  // ESC 关闭
  $effect(() => {
    if (!open) return;
    if (typeof window === "undefined") return;

    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        open = false;
      }
    };

    window.addEventListener("keydown", onKeydown);
    return () => window.removeEventListener("keydown", onKeydown);
  });

  async function persistPermission(next: ApprovalId) {
    if (next === permission) return;
    saving = true;
    try {
      await messageStore.setApproval(next);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(`权限设置保存失败：${msg}`);
    } finally {
      saving = false;
    }
  }

  async function handleSelect(id: ApprovalId) {
    if (isDisabled) return;

    // 当前级别：仅关闭菜单
    if (id === permission) {
      open = false;
      return;
    }

    // 第四级：需要用户确认
    if (id === "all") {
      open = false;
      const ok = await confirmStore.request({
        title: "AI团队的来源可信吗？",
        message: `⚠️ **高风险权限确认**

启用“全部权限”后，本项目中的AI，后续请求将不再逐项确认，可直接执行以下操作：

- **操作本计算机**：运行命令、启动/停止进程、读取系统信息等
- **写入项目外部**：修改当前项目目录之外的文件
- **执行任意代码**：运行脚本、安装依赖或调用外部程序
- **修改系统配置**：更改环境变量、系统设置或开发工具配置

> **风险提示：** 上述权限范围较大，可能导致数据丢失、配置被篡改或系统安全问题。请确认您了解相关风险，并仅在信任当前**AI团队**时继续启用。`,
        variant: "warning",
        destructive: true,
        markdown: true,
        confirmLabel: "我信任当前AI团队，启用",
        cancelLabel: "取消",
        size: "xl6",
      });
      if (!ok) return;
      await persistPermission("all");
      return;
    }

    // 前三级别：静默切换
    open = false;
    await persistPermission(id);
  }
</script>

<div bind:this={container} class="relative">
  <button
    type="button"
    disabled={isDisabled}
    onclick={() => (open = !open)}
    title={buttonTitle}
    aria-label={loading
      ? "权限设置：加载中"
      : saving
        ? "权限设置：保存中"
        : `权限设置：${current.label}`}
    aria-expanded={open}
    aria-haspopup="dialog"
    aria-busy={loading || saving}
    class="group relative flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-all duration-200 active:scale-90 active:bg-accent/80 disabled:cursor-not-allowed disabled:hover:bg-transparent {buttonHoverClass}"
  >
    {#if loading || saving}
      <span
        class="pointer-events-none absolute bottom-0.5 right-0.5 size-2.5 animate-spin rounded-full border border-muted-foreground/30 border-t-transparent"
        aria-hidden="true"
      ></span>
    {/if}

    {#if permission === "default"}
      <IconLock
        size={16}
        stroke={1.5}
        class="{current.color} opacity-70 transition-opacity group-hover:opacity-100"
      />
    {:else if permission === "config"}
      <IconSettings
        size={16}
        stroke={1.5}
        class="{current.color} opacity-70 transition-opacity group-hover:opacity-100"
      />
    {:else if permission === "code"}
      <IconCode
        size={16}
        stroke={1.5}
        class="{current.color} opacity-70 transition-opacity group-hover:opacity-100"
      />
    {:else}
      <IconAlertTriangle
        size={16}
        stroke={1.5}
        class="{current.color} opacity-70 transition-opacity group-hover:opacity-100"
      />
    {/if}
  </button>

  {#if open}
    <div
      class="absolute bottom-full right-0 z-50 mb-2 w-72 overflow-hidden rounded-xl border border-border/50 bg-popover shadow-xl animate-slide-up"
      role="dialog"
      aria-label="权限设置"
    >
      <div class="border-b border-border/50 px-3 py-2">
        <p class="text-xs font-medium text-foreground">权限设置</p>
        <p class="mt-0.5 text-[11px] text-muted-foreground">
          控制 AI 的操作范围
        </p>
      </div>

      <div class="p-1.5">
        {#each PERMISSION_LEVELS as level (level.id)}
          {@const Icon = level.icon}
          <button
            type="button"
            disabled={saving}
            onclick={() => handleSelect(level.id)}
            class="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span
              class="mt-0.5 flex size-4 shrink-0 items-center justify-center"
            >
              {#if permission === level.id}
                <span
                  class="flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground"
                >
                  <IconCheck size={10} stroke={2.5} />
                </span>
              {:else}
                <IconCircle
                  size={14}
                  stroke={1.5}
                  class="text-muted-foreground/50"
                />
              {/if}
            </span>
            <span class="min-w-0 flex-1">
              <span class="flex items-center gap-1.5">
                <Icon size={14} stroke={1.5} class={level.color} />
                <span class="text-xs font-medium text-foreground">
                  {level.label}
                </span>
              </span>
              <span
                class="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground"
              >
                {level.description}
              </span>
            </span>
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/PermissionPicker.svelte -->
<!--
  权限选择器 · 四级权限 · 前三级静默切换 · 第四级（全部权限）需确认
  值来源：safeApi().project.get("approval") / safeApi().project.set("approval", value)
  注意：PERMISSION_LEVELS 的 id 需与主进程 PERMITTYPE 枚举值保持一致；
  若后端枚举不同，仅需修改此常量中的 id。
  非严格匹配任何 id 的值一律按 default 处理（仅展示与交互层面，不回写存储）。
-->
<script lang="ts">
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { safeApi } from "$lib/utils/api";
  import {
    IconAlertTriangle,
    IconCheck,
    IconCircle,
    IconCode,
    IconLock,
    IconSettings,
  } from "@tabler/icons-svelte";
  import { onMount } from "svelte";

  // 原文件未包含 safeApi 的导入来源；请沿用项目现有方式导入或全局注入。
  // import { safeApi } from "……";

  /**
   * 四级权限定义。
   * id 需与主进程 PERMITTYPE 的持久化值一致。
   */
  const PERMISSION_LEVELS = [
    {
      id: "default",
      label: "默认权限",
      description: "仅允许 AI 写入项目路径（可读取全部路径）",
      icon: IconLock,
      color: "text-muted-foreground",
    },
    {
      id: "config",
      label: "配置权限",
      description: "包含默认权限，并允许 AI 自行配置 unigen",
      icon: IconSettings,
      color: "text-primary",
    },
    {
      id: "code",
      label: "代码权限",
      description: "包含配置权限，并允许 AI 自行创建并执行代码",
      icon: IconCode,
      color: "text-amber-500",
    },
    {
      id: "all",
      label: "全部权限",
      description: "放行 AI 的全部要求，存在安全风险",
      icon: IconAlertTriangle,
      color: "text-destructive",
    },
  ] as const;

  type PermissionLevel = (typeof PERMISSION_LEVELS)[number];
  type PermissionId = PermissionLevel["id"];

  const DEFAULT_PERMISSION: PermissionId = "default";

  function normalizePermission(value: unknown): PermissionId {
    if (typeof value !== "string") return DEFAULT_PERMISSION;

    return (
      PERMISSION_LEVELS.find((level) => level.id === value)?.id ??
      DEFAULT_PERMISSION
    );
  }

  let {
    disabled = false,
    onChange = () => {},
  }: {
    disabled?: boolean;
    /** 用户选择新的权限级别并成功持久化后触发；value 已规范化为合法 id */
    onChange?: (value: string) => void;
  } = $props();

  let open = $state(false);
  let container = $state<HTMLDivElement>();
  let permission = $state<PermissionId>(DEFAULT_PERMISSION);
  let loading = $state(true);
  let saving = $state(false);

  /** 当前值对应的级别；permission 已规范化，因此这里一定命中 */
  let current = $derived(
    PERMISSION_LEVELS.find((level) => level.id === permission) ??
      PERMISSION_LEVELS[0],
  );

  let isDisabled = $derived(disabled || loading || saving);

  /** 第四级时按钮 hover 使用危险色，其余使用普通强调色 */
  let buttonHoverClass = $derived(
    current.id === "all"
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

  onMount(() => {
    let cancelled = false;

    (async () => {
      const stored = await safeApi().project.get("approval");
      if (cancelled) return;

      permission = normalizePermission(stored);
      loading = false;
    })();

    return () => {
      cancelled = true;
    };
  });

  // disabled / loading / saving 时立即收起菜单
  $effect(() => {
    if (disabled || loading || saving) open = false;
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

  async function persistPermission(next: PermissionId) {
    if (next === permission) return;

    saving = true;
    await safeApi().project.set({
      key: "approval",
      value: next,
    });
    permission = next;
    saving = false;
    onChange(next);
  }

  async function handleSelect(level: PermissionLevel) {
    if (isDisabled) return;

    // 点击当前规范化后的级别：仅关闭菜单
    if (level.id === permission) {
      open = false;
      return;
    }

    // 第四级：需要用户确认
    if (level.id === "all") {
      open = false;
      const ok = await confirmStore.request({
        title: "当前办事流程可信吗？",
        message: `⚠️ **高风险权限确认**

启用“全部权限”后，本项目中的AI，后续请求将不再逐项确认，可直接执行以下操作：

- **操作本计算机**：运行命令、启动/停止进程、读取系统信息等
- **写入项目外部**：修改当前项目目录之外的文件
- **执行任意代码**：运行脚本、安装依赖或调用外部程序
- **修改系统配置**：更改环境变量、系统设置或开发工具配置

> **风险提示：** 上述权限范围较大，可能导致数据丢失、配置被篡改或系统安全问题。请确认您了解相关风险，并仅在信任当前**办事流程**时继续启用。`,
        variant: "warning",
        destructive: true,
        markdown: true,
        confirmLabel: "我信任当前办事流程，可以启用",
        cancelLabel: "取消",
        size: "xl6",
      });
      if (!ok) return;
      await persistPermission(level.id);
      return;
    }

    // 前三级别：静默切换
    open = false;
    await persistPermission(level.id);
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

    {#if current.id === "default"}
      <IconLock
        size={16}
        stroke={1.5}
        class="{current.color} opacity-70 transition-opacity group-hover:opacity-100"
      />
    {:else if current.id === "config"}
      <IconSettings
        size={16}
        stroke={1.5}
        class="{current.color} opacity-70 transition-opacity group-hover:opacity-100"
      />
    {:else if current.id === "code"}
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
            onclick={() => handleSelect(level)}
            class="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span
              class="mt-0.5 flex size-4 shrink-0 items-center justify-center"
            >
              {#if current.id === level.id}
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

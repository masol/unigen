<!-- packages/renderer/src/route/page/settings/commands/CommandEditorDialog.svelte -->
<script lang="ts">
  import IconPickerView from "$lib/components/dialog/IconPickerView.svelte";
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import { Textarea } from "$lib/components/ui/textarea";
  import type { DialogComponentProps } from "$lib/types/dialog";
  import {
    IconAlertTriangle,
    IconDeviceFloppy,
    IconWand,
    IconX,
  } from "@tabler/icons-svelte";
  import type { ChatCommand, CommandEditorResult } from "./types";

  type Props = DialogComponentProps<CommandEditorResult | null> & {
    /**
     * 待编辑的命令。数据通过 props 注入，避免在对话框内二次请求 API 引入
     * 不必要的加载态——调用方已经持有最新的命令对象。
     */
    command: ChatCommand;
  };
  let { command, onClose, onCancel }: Props = $props();

  type View = "form" | "icon";

  let view = $state<View>("form");
  let error = $state<string | null>(null);

  /**
   * 仅在打开对话框时计算一次——`dialogStore.safeShow` 每次都会创建新实例，
   * 所以这里不使用 `$derived`（否则 command 属性变化时会跟着重算）。
   * 作为常量用于对比初始值（dirty 判定）。
   */
  const initial = {
    id: command.id,
    label: (command.label ?? "").trim(),
    icon: command.icon || "IconTerminal2",
    desc: (command.desc ?? "").trim(),
  };

  let form = $state({ ...initial });

  const dirty = $derived.by(() => {
    return (
      form.id.trim() !== initial.id ||
      form.label.trim() !== initial.label ||
      form.icon.trim() !== initial.icon ||
      form.desc.trim() !== initial.desc
    );
  });

  /** 生成随机唯一 ID：与 `ProjectTypeEditorDialog` 保持一致，直接用 UUID。 */
  function generateId() {
    form.id = crypto.randomUUID();
  }

  function handleSave() {
    error = null;
    if (!dirty) return;

    const id = form.id.trim();
    const label = form.label.trim();
    const icon = form.icon.trim() || "IconTerminal2";
    const desc = form.desc.trim();

    if (!id) {
      error = "命令 ID 不能为空";
      return;
    }
    if (!label) {
      error = "命令名称不能为空";
      return;
    }

    // 关闭对话框并把差异交还调用方——调用方会在 close 之后调用
    // `commandsStore.update()` 并负责转圈与列表刷新（参考
    // `ProjectTypeEditorDialog` 中 `handlePublish` 的做法，避免「对话框内
    // 刷新列表」带来的视觉/状态冲突）。
    onClose({ id, label, icon, desc });
  }

  function handleCancel() {
    onCancel();
  }
</script>

<div class="flex flex-col gap-5">
  <div class="flex items-start justify-between gap-4">
    <div class="min-w-0">
      <h2 class="text-lg font-medium text-foreground">编辑外援</h2>
      <p class="mt-1 text-xs text-muted-foreground">
        修改命令名、图标、ID 与描述。修改 ID 会同步重命名命令目录。
      </p>
    </div>
    <Button
      variant="ghost"
      size="icon"
      onclick={handleCancel}
      aria-label="关闭"
      title="关闭"
      class="-mr-1 -mt-1 size-8 rounded-lg text-muted-foreground hover:text-foreground"
    >
      <IconX size={18} stroke={1.5} />
    </Button>
  </div>

  {#if view === "icon"}
    <IconPickerView
      selected={form.icon}
      onSelect={(name) => {
        form.icon = name;
        view = "form";
      }}
      onBack={() => (view = "form")}
    />
  {:else}
    <div class="space-y-4">
      {#if error}
        <div
          class="flex gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
        >
          <IconAlertTriangle size={16} stroke={1.5} class="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      {/if}

      <div class="flex items-end gap-4">
        <div class="space-y-2">
          <span class="text-xs font-medium text-foreground">图标</span>
          <button
            type="button"
            onclick={() => (view = "icon")}
            aria-label="选择图标"
            title="更换图标"
            class="group flex h-12 items-center gap-2 rounded-xl border border-border/50 bg-background px-3 shadow-sm transition-all duration-200 hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <RuntimeIcon name={form.icon} size={20} />
            <span
              class="text-xs text-muted-foreground transition-colors group-hover:text-foreground"
            >
              更换
            </span>
          </button>
        </div>

        <div class="min-w-0 flex-1 space-y-2">
          <label
            class="text-xs font-medium text-foreground"
            for="command-editor-label"
          >
            命令名称
          </label>
          <Input
            id="command-editor-label"
            bind:value={form.label}
            placeholder="如 /export"
            class="h-12 rounded-xl border-border/50 text-sm"
          />
        </div>
      </div>

      <div class="space-y-2">
        <label
          class="text-xs font-medium text-foreground"
          for="command-editor-id"
        >
          命令 ID（目录名）
        </label>
        <div class="relative">
          <Input
            id="command-editor-id"
            bind:value={form.id}
            placeholder="命令的唯一标识，例如 export"
            class="h-12 rounded-xl border-border/50 pr-12 font-mono text-sm"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onclick={generateId}
            aria-label="生成随机 ID"
            title="生成随机 ID"
            class="absolute right-1.5 top-1/2 size-9 -translate-y-1/2 rounded-lg text-muted-foreground hover:text-foreground"
          >
            <IconWand size={16} stroke={1.5} />
          </Button>
        </div>
      </div>

      <div class="space-y-2">
        <label
          class="text-xs font-medium text-foreground"
          for="command-editor-desc"
        >
          描述
        </label>
        <Textarea
          id="command-editor-desc"
          bind:value={form.desc}
          rows={6}
          placeholder="命令说明，可包含参数与用法示例"
          class="resize-none rounded-xl border-border/50 text-sm"
        />
      </div>
    </div>
  {/if}

  {#if view === "form"}
    <div
      class="flex flex-col-reverse gap-2 border-t border-border/50 pt-4 sm:flex-row sm:justify-end"
    >
      <Button variant="outline" class="rounded-xl" onclick={handleCancel}>
        取消
      </Button>
      <Button class="gap-1.5 rounded-xl" onclick={handleSave} disabled={!dirty}>
        <IconDeviceFloppy size={16} stroke={1.5} />
        保存
      </Button>
    </div>
  {/if}
</div>

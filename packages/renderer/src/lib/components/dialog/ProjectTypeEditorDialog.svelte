<!-- packages/renderer/src/lib/components/dialog/ProjectTypeEditorDialog.svelte -->
<script lang="ts">
  import IconPickerView from "$lib/components/dialog/IconPickerView.svelte";
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Button } from "$lib/components/ui/button";
  import { Input } from "$lib/components/ui/input";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { Textarea } from "$lib/components/ui/textarea";
  import type { DialogComponentProps } from "$lib/types/dialog";
  import { safeApi } from "$lib/utils/api";
  import {
    IconAlertTriangle,
    IconDeviceFloppy,
    IconUpload,
    IconWand,
    IconX,
  } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";

  type ProjectTypeEntry = {
    id: string;
    name: string;
    description: string;
    icon: string;
    author?: string;
    version?: string;
  };
  export type ProjectTypeMeta = {
    entry: ProjectTypeEntry;
    type: Record<string, unknown>;
  };

  type Props = DialogComponentProps<ProjectTypeMeta | null>;
  let { onClose, onCancel }: Props = $props();

  type View = "form" | "icon";

  let view = $state<View>("form");
  let loading = $state(true);
  let saving = $state(false);
  let error = $state<string | null>(null);
  let original = $state<ProjectTypeMeta | null>(null);

  let form = $state({
    id: "",
    name: "",
    description: "",
    icon: "IconFolder",
  });

  const dirty = $derived.by(() => {
    if (!original) return false;
    return (
      form.id.trim() !== original.entry.id ||
      form.name.trim() !== original.entry.name ||
      form.description.trim() !== original.entry.description ||
      form.icon.trim() !== original.entry.icon
    );
  });

  const busy = $derived(saving);

  function generateId() {
    form.id = crypto.randomUUID();
  }

  function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  function applyMeta(meta: ProjectTypeMeta) {
    original = meta;
    form = {
      id: meta.entry.id,
      name: meta.entry.name,
      description: meta.entry.description,
      icon: meta.entry.icon,
    };
  }

  async function load() {
    loading = true;
    error = null;
    try {
      const meta =
        (await safeApi().prjtype.readProjectMeta()) as ProjectTypeMeta | null;
      if (!meta) {
        error = "读取项目信息失败";
        return;
      }
      applyMeta(meta);
    } catch (err) {
      error = messageOf(err);
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void load();
  });

  async function saveInternal(): Promise<ProjectTypeMeta | null> {
    error = null;

    const id = form.id.trim();
    const name = form.name.trim();
    const description = form.description.trim();
    const icon = form.icon.trim();

    if (!id) {
      error = "类型路径不能为空";
      return null;
    }
    if (!name) {
      error = "名称不能为空";
      return null;
    }
    if (!icon) {
      error = "图标不能为空";
      return null;
    }

    saving = true;
    try {
      const meta = (await safeApi().prjtype.updateProjectMeta({
        id,
        name,
        description,
        icon,
      })) as ProjectTypeMeta | null;

      if (!meta) {
        error = "保存失败";
        return null;
      }
      applyMeta(meta);
      return meta;
    } catch (err) {
      error = messageOf(err);
      return null;
    } finally {
      saving = false;
    }
  }

  async function handleSave() {
    if (busy || !original || !dirty) return;
    const meta = await saveInternal();
    if (meta) onClose(meta);
  }

  async function handlePublish() {
    if (busy || !original) return;
    error = null;

    let meta = original;
    if (dirty) {
      const savedMeta = await saveInternal();
      if (!savedMeta) return;
      meta = savedMeta;
    }

    // 先关闭当前编辑器，再触发发布，避免发布确认框与编辑器叠加。
    onClose(meta);

    const result = (await safeApi().prjtype.publishProjectMeta()) as {
      canceled: boolean;
      type?: ProjectTypeEntry;
    } | null;

    if (!result) return;
    if (result.canceled) {
      toast("已取消发布");
      return;
    }

    toast.success(
      result.type?.name ? `已发布：${result.type.name}` : "已发布到全局类型库",
    );
  }

  function handleCancel() {
    if (busy) return;
    onCancel();
  }
</script>

<div class="flex flex-col gap-5">
  <div class="flex items-start justify-between gap-4">
    <h2 class="text-lg font-medium text-foreground">编辑项目模板</h2>
    <Button
      variant="ghost"
      size="icon"
      onclick={handleCancel}
      disabled={busy}
      aria-label="关闭"
      title="关闭"
      class="-mr-1 -mt-1 size-8 rounded-lg text-muted-foreground hover:text-foreground"
    >
      <IconX size={18} stroke={1.5} />
    </Button>
  </div>

  {#if loading}
    <div class="space-y-4">
      <Skeleton class="h-14 rounded-xl" />
      <Skeleton class="h-20 rounded-xl" />
      <Skeleton class="h-24 rounded-xl" />
    </div>
  {:else if view === "icon"}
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
            for="project-type-name"
          >
            名称
          </label>
          <Input
            id="project-type-name"
            bind:value={form.name}
            placeholder="项目模板名称"
            class="h-12 rounded-xl border-border/50 text-sm"
          />
        </div>
      </div>

      <div class="space-y-2">
        <label
          class="text-xs font-medium text-foreground"
          for="project-type-id"
        >
          类型目录名（ID）
        </label>
        <div class="relative">
          <Input
            id="project-type-id"
            bind:value={form.id}
            placeholder="仓库中的目录名，同时作为唯一 ID，例如 agent"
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
          for="project-type-description"
        >
          描述
        </label>
        <Textarea
          id="project-type-description"
          bind:value={form.description}
          rows={3}
          placeholder="一句话描述该类型"
          class="resize-none rounded-xl border-border/50 text-sm"
        />
      </div>
    </div>
  {/if}

  {#if view === "form"}
    <div
      class="flex flex-col gap-2 border-t border-border/50 pt-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <Button
        variant="outline"
        class="gap-1.5 rounded-xl"
        onclick={handlePublish}
        disabled={loading || busy || !original}
        title="发布到全局类型库"
      >
        <IconUpload size={16} stroke={1.5} />
        发布
      </Button>

      <div class="flex flex-col-reverse gap-2 sm:flex-row">
        <Button
          variant="outline"
          class="rounded-xl"
          onclick={handleCancel}
          disabled={busy}
        >
          取消
        </Button>
        <Button
          class="gap-1.5 rounded-xl"
          onclick={handleSave}
          disabled={loading || busy || !dirty}
        >
          <IconDeviceFloppy size={16} stroke={1.5} />
          保存
        </Button>
      </div>
    </div>
  {/if}
</div>

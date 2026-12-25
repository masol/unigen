<script lang="ts">
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { Separator } from "$lib/components/ui/separator";
  import { configStore } from "$lib/store/config.svelte";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { commandCenter } from "$lib/utils/commands/center";
  import { eventToCombo, formatCombo } from "$lib/utils/commands/keycode";
  import evtbus from "$lib/utils/evtbus";
  import autoAnimate from "@formkit/auto-animate";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";

  import CommandGroupCard from "./CommandGroupCard.svelte";
  import EmptyState from "./EmptyState.svelte";
  import KeybindingHeader from "./KeybindingHeader.svelte";
  import KeybindingStats from "./KeybindingStats.svelte";
  import KeybindingToolbar from "./KeybindingToolbar.svelte";
  import RecordingBar from "./RecordingBar.svelte";
  import {
    ALL_CATEGORY,
    getCategoryLabel,
    sortCategoryLabels,
    UNCATEGORIZED_LABEL,
  } from "./category";
  import type { CommandGroup, CommandInfo, KeybindingStatsData } from "./types";

  // ── Commands（devOnly 过滤） ──────────────────────────────
  const allCommands = $derived<CommandInfo[]>(
    commandCenter
      .getAllDescriptors()
      .filter((c) => configStore.showDevUI || !c.devOnly),
  );

  const commandById = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const map = new Map<string, CommandInfo>();
    for (const cmd of allCommands) {
      map.set(cmd.id, cmd);
    }
    return map;
  });

  const categories = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const labels = new Set<string>();
    for (const cmd of allCommands) {
      labels.add(getCategoryLabel(cmd.category));
    }
    return [ALL_CATEGORY, ...sortCategoryLabels([...labels])];
  });

  // ── 绑定（响应式桥接 KeybindConfig） ────────────────────
  const bindings = $derived(configStore.keybinding.keybindings ?? {});

  // ── 响应式 UI 状态 ─────────────────────────────────────
  let searchQuery = $state("");
  let activeCategory = $state(ALL_CATEGORY);

  let recordingCommandId = $state<string | null>(null);
  let pendingCombo = $state<string | null>(null);
  let conflictCommandId = $state<string | null>(null);

  // ── 派生：按搜索 / 分类过滤 ─────────────────────────────
  const filteredCommands = $derived.by(() => {
    let cmds = allCommands;
    if (activeCategory !== ALL_CATEGORY) {
      cmds = cmds.filter(
        (c) => getCategoryLabel(c.category) === activeCategory,
      );
    }
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      cmds = cmds.filter((c) => {
        const label = getCategoryLabel(c.category);
        const haystack =
          `${c.id} ${c.label} ${c.description ?? ""} ${c.category ?? ""} ${label}`.toLowerCase();
        return haystack.includes(q);
      });
    }
    return cmds;
  });

  const groupedCommands: CommandGroup[] = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const map = new Map<string, CommandInfo[]>();
    for (const cmd of filteredCommands) {
      const label = getCategoryLabel(cmd.category);
      const bucket = map.get(label);
      if (bucket) {
        bucket.push(cmd);
      } else {
        map.set(label, [cmd]);
      }
    }
    return [...map.entries()]
      .sort(([a], [b]) =>
        a === UNCATEGORIZED_LABEL
          ? 1
          : b === UNCATEGORIZED_LABEL
            ? -1
            : a.localeCompare(b, "zh-CN"),
      )
      .map(([category, commands]) => ({ category, commands }));
  });

  const stats: KeybindingStatsData = $derived.by(() => {
    const visibleIds = new Set(allCommands.map((c) => c.id));
    let boundCount = 0;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const comboToCmds = new Map<string, string[]>();

    for (const [cmdId, combos] of Object.entries(bindings)) {
      if (!visibleIds.has(cmdId)) continue;
      if (combos.length > 0) boundCount++;
      for (const combo of combos) {
        const arr = comboToCmds.get(combo) ?? [];
        arr.push(cmdId);
        comboToCmds.set(combo, arr);
      }
    }

    const conflictCount = [...comboToCmds.values()].filter(
      (ids) => new Set(ids).size > 1,
    ).length;

    return {
      total: allCommands.length,
      bound: boundCount,
      unbound: allCommands.length - boundCount,
      conflicts: conflictCount,
    };
  });

  function getCommandLabel(cmdId: string): string {
    return commandById.get(cmdId)?.label ?? cmdId;
  }

  // ── 绑定操作 ────────────────────────────────────────────
  function addBinding(cmdId: string, combo: string): void {
    configStore.keybinding.addBinding(cmdId, combo);
  }

  function removeBinding(cmdId: string, combo: string): void {
    configStore.keybinding.removeBinding(cmdId, combo);
  }

  async function resetToDefaults(): Promise<void> {
    const confirmed = await confirmStore.request({
      title: "重置快捷键为默认方案？",
      message: "当前所有自定义快捷键都会被默认方案覆盖，此操作无法撤销。",
      destructive: true,
      variant: "question",
    });
    if (!confirmed) return;

    await configStore.keybinding.resetToDefaults();
    toast.success("快捷键已恢复为默认方案");
  }

  // ── 录制 ───────────────────────────────────────────────
  function startRecording(cmdId: string): void {
    recordingCommandId = cmdId;
    pendingCombo = null;
    conflictCommandId = null;
    configStore.keybinding.beginRecording();
    if (typeof document !== "undefined") {
      (document.activeElement as HTMLElement | null)?.blur?.();
    }
  }

  function stopRecording(): void {
    configStore.keybinding.endRecording();
    recordingCommandId = null;
    pendingCombo = null;
    conflictCommandId = null;
  }

  function confirmOverride(): void {
    if (!pendingCombo || !recordingCommandId || !conflictCommandId) return;
    removeBinding(conflictCommandId, pendingCombo);
    addBinding(recordingCommandId, pendingCombo);
    stopRecording();
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!recordingCommandId) return;

    event.preventDefault();
    event.stopPropagation();

    // 单独的 Esc → 取消录制（Esc 不参与可绑定键，保留"退出"语义）
    if (
      event.key === "Escape" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      stopRecording();
      return;
    }

    const combo = eventToCombo(event);
    if (!combo) return;

    const hasModifier =
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey;
    const isFKey = /^f\d+$/i.test(event.key);

    // 冲突检测
    const existingCmdId = configStore.keybinding.findCommandByHotkey(combo);
    if (existingCmdId && existingCmdId !== recordingCommandId) {
      conflictCommandId = existingCmdId;
      pendingCombo = combo;
      return;
    }
    if (existingCmdId === recordingCommandId) {
      stopRecording();
      return;
    }

    // 单键 + 全局命令：hotkeys-js 的默认 filter 只拦截 input/textarea，
    // 对 contenteditable（如 Tiptap 编辑器）不生效，单键可能误触发。
    // 这里给一次非阻塞提示，仍允许绑定（尊重用户选择）。
    const isSingleKey = !hasModifier && !isFKey;
    const isLocalCommand =
      commandCenter.get(recordingCommandId)?.local === true;
    if (isSingleKey && !isLocalCommand) {
      toast.warning(
        `「${getCommandLabel(recordingCommandId)}」为全局命令，单键 ${formatCombo(combo)} 可能在富文本编辑器中误触发。`,
        { duration: 5000 },
      );
    }

    addBinding(recordingCommandId, combo);
    stopRecording();
  }

  onMount(() => {
    // Electron 主进程 before-input-event 转发的补充捕获路径。
    // 用于捕获 Electron 自身可能拦截的键盘事件（如 Ctrl+W / Ctrl+R 等），
    // 使这些组合键在录制时仍能被识别。
    const handler = (evt: {
      key: string;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
    }) => {
      handleKeydown({
        ...evt,
        preventDefault: () => {},
        stopPropagation: () => {},
        code: "",
        bubbles: true,
        cancelable: true,
        composed: true,
        type: "keydown",
        target: null,
        currentTarget: null,
      } as unknown as KeyboardEvent);
    };
    evtbus.on("before-input-evt", handler);
    return () => {
      evtbus.off("before-input-evt", handler);
      // 组件卸载时若仍处于录制状态，释放 hotkeys-js 屏蔽。
      configStore.keybinding.endRecording();
    };
  });

  // 命令列表可能因 showDevUI 切换而重算；若当前分类已不可见，回落到"全部"
  $effect(() => {
    if (
      activeCategory !== ALL_CATEGORY &&
      !categories.includes(activeCategory)
    ) {
      activeCategory = ALL_CATEGORY;
    }
  });
</script>

<svelte:window onkeydown={handleKeydown} />

<div class="w-full h-full bg-background flex flex-col overflow-hidden">
  <KeybindingHeader
    resetDisabled={allCommands.length === 0 || stats.bound === 0}
    onReset={resetToDefaults}
  />

  <div class="flex-1 min-h-0">
    <ScrollArea class="h-full">
      <div class="px-8 lg:px-12 py-8 space-y-8">
        <KeybindingStats {stats} />

        <!-- Main card -->
        <div
          class="rounded-2xl border border-border/50 bg-card shadow-sm overflow-hidden
                           transition-all duration-200 hover:shadow-lg hover:border-border"
        >
          {#if allCommands.length === 0}
            <div class="p-6">
              <EmptyState
                title="暂无可用命令"
                hint="当前命令中心尚未注册任何命令，请先注册命令后再来配置快捷键"
              />
            </div>
          {:else}
            <div class="p-6">
              <KeybindingToolbar
                bind:searchQuery
                bind:activeCategory
                {categories}
              />
            </div>

            <Separator class="bg-border/30" />

            <div class="p-6 space-y-8" use:autoAnimate>
              {#if groupedCommands.length === 0}
                <EmptyState
                  title="未找到匹配的命令"
                  hint="尝试使用不同的搜索关键词或切换分类"
                />
              {:else}
                {#each groupedCommands as group (group.category)}
                  <CommandGroupCard
                    {group}
                    {bindings}
                    {recordingCommandId}
                    onStartRecording={startRecording}
                    onRemoveBinding={removeBinding}
                  />
                {/each}
              {/if}
            </div>
          {/if}
        </div>

        <!-- 页面底部呼吸空间 -->
        <div class="h-8"></div>
      </div>
    </ScrollArea>
  </div>

  {#if recordingCommandId}
    <RecordingBar
      {recordingCommandId}
      recordingLabel={getCommandLabel(recordingCommandId)}
      {conflictCommandId}
      conflictLabel={conflictCommandId
        ? getCommandLabel(conflictCommandId)
        : ""}
      {pendingCombo}
      onCancel={stopRecording}
      onOverride={confirmOverride}
    />
  {/if}
</div>

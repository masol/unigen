<!-- packages/renderer/src/route/page/fallback/workbench/Workbench.svelte -->
<!-- Agent 对话工作台：唯一主视图 -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { configStore } from "$lib/store/config.svelte";
  import type { ChatCommand } from "$lib/store/local/commands.store.svelte";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { sessionStore } from "$lib/store/local/session.store.svelte";
  import { eventToCombo } from "$lib/utils/commands/keycode";
  import { toast } from "svelte-sonner";
  import { fade } from "svelte/transition";
  import { ChatInput } from "./chat-input";
  import ChatMessageList from "./ChatMessageList.svelte";
  import { confirmClearAll } from "./confirm.svelte";
  import TypingDots from "./TypingDots.svelte";
  import WorkbenchHeader from "./WorkbenchHeader.svelte";

  // ── 局部快捷键 ─────────────────────────────────────────
  // 白名单登记在 Workbench 层处理的 local 命令。顺序决定命中优先级——
  // 若用户误把两条命令绑到同一 combo，只有靠前的生效，避免双发。
  const LOCAL_SHORTCUT_IDS = [
    "chat.copyMessage",
    "chat.copyAll",
    "chat.scrollToMessageTop",
    "chat.scrollToMessageBottom",
    "chat.jumpToBottom",
  ] as const;
  type LocalShortcutId = (typeof LOCAL_SHORTCUT_IDS)[number];

  // 通过 Svelte 5 的 `export function` 暴露 ChatMessageList 的动作方法。
  // 这些动作与内部 activeId / longMessageId / 虚拟滚动实例强耦合，不适宜
  // 在 Workbench 内部重复实现，因此仅转发调用。
  let chatList = $state<ReturnType<typeof ChatMessageList>>();

  /** 判断事件目标是否落在可编辑控件上；是则放行给浏览器 / 控件自行处理。 */
  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
  }

  /**
   * 匹配单条命令：与 ChatInput 中 `isComboForCmd` 使用相同机制。
   * - 录制中跳过，避免设置页被聊天热键干扰；
   * - 通过 `findCommandByHotkey` 反查，保证与配置中心（hotkeys-js 那套）
   *   完全一致，不产生双份真相。
   */
  function matchCommand(event: KeyboardEvent, cmdId: string): boolean {
    if (configStore.keybinding.isRecording) return false;
    const combo = eventToCombo(event);
    if (!combo) return false;
    return configStore.keybinding.findCommandByHotkey(combo) === cmdId;
  }

  async function runShortcut(cmdId: LocalShortcutId): Promise<void> {
    switch (cmdId) {
      case "chat.jumpToBottom":
        chatList?.jumpToBottom();
        return;
      case "chat.scrollToMessageTop":
        chatList?.scrollActiveTop();
        return;
      case "chat.scrollToMessageBottom":
        chatList?.scrollActiveBottom();
        return;
      case "chat.copyMessage": {
        const ok = await chatList?.copyActiveMessage();
        if (ok) toast.success("已复制当前消息");
        else toast.warning("当前没有可复制的消息");
        return;
      }
      case "chat.copyAll": {
        const ok = await chatList?.copyActiveAll();
        if (ok) toast.success("已复制当前消息（含思考历史）");
        else toast.warning("当前没有可复制的消息");
        return;
      }
    }
  }

  /**
   * 全局快捷键调度。
   *
   * 约束：
   * 1. 已被子组件（ChatInput 的 textarea）preventDefault 的事件不再处理，
   *    与 `chat.send` 保持井水不犯河水；
   * 2. 落在 input / textarea / contenteditable 的事件直接放行，
   *    保证浏览器原生复制/粘贴/输入行为不被覆盖；
   * 3. 录制模式由 `matchCommand` 内部短路，无需额外判断。
   */
  function handleGlobalKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    if (isEditableTarget(event.target)) return;

    for (const cmdId of LOCAL_SHORTCUT_IDS) {
      if (!matchCommand(event, cmdId)) continue;
      event.preventDefault();
      void runShortcut(cmdId).catch((err) => {
        toast.error(err instanceof Error ? err.message : "快捷键操作失败");
      });
      return;
    }
  }

  function blurActive() {
    if (typeof document === "undefined") return;
    (document.activeElement as HTMLElement | null)?.blur();
  }

  // 进入同步态时主动 blur，避免焦点仍留在即将禁用的输入框上
  $effect(() => {
    if (!messageStore.isReloading) return;
    blurActive();
  });

  // const instanceId = crypto.randomUUID();
  // const mountedAt = performance.now();
  // onMount(() => {
  //   console.error("[Workbench] mount", instanceId, mountedAt);
  //   return () => {
  //     console.error("[Workbench] cleanup", instanceId);
  //   };
  // });

  // onDestroy(() => {
  //   console.error("[Workbench] destroy", instanceId);
  // });

  // function isCommand(userInput: string) {
  //   const firstNonWhitespaceIndex = userInput.search(/\S/);
  //   if (firstNonWhitespaceIndex < 0) {
  //     return false;
  //   }

  //   const commandMarker = userInput[firstNonWhitespaceIndex];
  //   const nextChar = userInput[firstNonWhitespaceIndex + 1];

  //   // 命令必须以 / 开头；但 // 和 /* 更可能是源码注释，不能当作命令。
  //   if (commandMarker !== "/" || nextChar === "/" || nextChar === "*") {
  //     return false;
  //   }
  //   return true;
  // }

  /**
   * 发送入口。
   *
   * tools / skills 的唯一真源是 messageStore.selectedTools/selectedSkills，
   * 由 messageStore 在 AIResponse 启动时直接快照读取；此处只负责把附件路径落到
   * 用户消息上，并驱动 AIResponse 启动本轮对话。
   */
  async function handleSend(content: string, files: string[] = []) {
    const trimmed = content.trim();
    if (
      !trimmed ||
      messageStore.isLoading ||
      messageStore.isReloading ||
      messageStore.isDeleting
    )
      return;

    blurActive();

    if (trimmed === "/clear") {
      await handleClear();
      return;
    }

    // const bCmd = isCommand(trimmed);

    const userMsg = messageStore.addMessage({
      role: "user",
      content: trimmed,
      files,
    });

    await messageStore.AIResponse(userMsg); //, bCmd ? "cmd" : null);
  }

  async function handleClear() {
    if (
      !messageStore.hasMessages ||
      messageStore.isLoading ||
      messageStore.isReloading ||
      messageStore.isDeleting
    )
      return;
    blurActive();
    const ok = await confirmClearAll();
    if (!ok) return;
    await messageStore.clear();
  }

  function handleCommand(cmd: ChatCommand) {
    if (cmd.id === "clear") {
      void handleClear();
    }
  }

  function handleRecord() {
    toast.warning("语音输入功能尚未实现");
  }

  async function onNewSession() {
    await sessionStore.createSession();
    document.getElementById("chat-input")?.focus();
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

<svelte:window onkeydown={handleGlobalKeydown} />

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <WorkbenchHeader onClear={handleClear} />

  <main class="flex min-h-0 flex-1 flex-col">
    <div class="min-h-0 flex-1 overflow-hidden">
      {#if messageStore.isReloading}
        <div
          class="flex h-full w-full items-center justify-center"
          in:fade={{ duration: 120 }}
        >
          <div
            class="flex flex-col items-center gap-3 rounded-2xl border border-border/50 bg-muted/30 px-6 py-5"
          >
            <TypingDots label="正在同步会话…" />
            <p class="text-xs text-muted-foreground">正在读取消息与追踪信息</p>
          </div>
        </div>
      {:else}
        <!--
          最外层渲染兜底：捕获 ChatMessageList / ChatRoundNav / EmptyState 等
          的渲染期异常，避免 effect flush 被打断后工作台永久停留在上一帧。
          ChatMessageList 内部还有单条消息级 boundary，两者是互补关系。
        -->
        <svelte:boundary>
          <ChatMessageList bind:this={chatList} />
          {#snippet failed(error, reset)}
            <div class="flex h-full w-full items-center justify-center p-6">
              <div
                class="w-full max-w-md space-y-4 rounded-2xl border border-destructive/30 bg-destructive/5 p-6 text-center"
              >
                <div class="text-sm font-medium text-destructive">
                  对话视图渲染出错
                </div>
                <p
                  class="text-xs leading-relaxed text-muted-foreground wrap-break-word"
                >
                  {errorText(error)}
                </p>
                <div class="flex items-center justify-center gap-2">
                  <Button variant="secondary" size="sm" onclick={reset}>
                    重试渲染
                  </Button>
                  <Button variant="ghost" size="sm" onclick={handleClear}>
                    清空对话
                  </Button>
                </div>
              </div>
            </div>
          {/snippet}
        </svelte:boundary>
      {/if}
    </div>

    <ChatInput
      onSend={handleSend}
      onCommand={handleCommand}
      onRecord={handleRecord}
      {onNewSession}
    />
  </main>
</div>

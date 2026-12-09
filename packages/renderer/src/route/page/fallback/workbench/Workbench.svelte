<!-- packages/renderer/src/route/page/fallback/workbench/Workbench.svelte -->
<!-- Agent 对话工作台：唯一主视图 -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { configStore } from "$lib/store/config.svelte";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { sessionStore } from "$lib/store/local/session.store.svelte";
  import { eventToCombo } from "$lib/utils/commands/keycode";
  import type { ChatCommandBase as ChatCommand } from "@app/main/types";
  import { toast } from "svelte-sonner";
  import { fade } from "svelte/transition";
  import { ChatInput } from "./chat-input";
  import ChatMessageList from "./ChatMessageList.svelte";
  import { confirmClearAll } from "./confirm.svelte";
  import TypingDots from "./TypingDots.svelte";
  import WorkbenchHeader from "./WorkbenchHeader.svelte";

  // ── 局部快捷键 ─────────────────────────────────────────
  const LOCAL_SHORTCUT_IDS = [
    "chat.copyMessage",
    "chat.copyAll",
    "chat.scrollToMessageTop",
    "chat.scrollToMessageBottom",
    "chat.jumpToBottom",
  ] as const;
  type LocalShortcutId = (typeof LOCAL_SHORTCUT_IDS)[number];

  let chatList = $state<ReturnType<typeof ChatMessageList>>();

  /** 判断事件目标是否落在可编辑控件上；是则放行给浏览器 / 控件自行处理。 */
  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
  }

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
   * 1. 已被子组件（ChatInput 的 textarea）preventDefault 的事件不再处理；
   * 2. 落在 input / textarea / contenteditable 的事件直接放行；
   * 3. 录制模式由 `matchCommand` 内部短路。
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

  /**
   * 判定用户输入是否为"命令"。
   *
   * 规则：
   *   - 跳过前导空白，取首个非空白字符；
   *   - 必须是 "/"；
   *   - 紧随的字符若是 "/"、"*" 或空格，则视为源码注释 / 普通以斜杠开头的
   *     文本 —— 一律不算命令。
   *
   * 该判定只看首几字节，不扫描全字符串，避免长输入下的无谓开销。
   */
  function detectCommand(input: string): { isCommand: boolean; body: string } {
    const firstNonWhitespaceIndex = input.search(/\S/);
    if (firstNonWhitespaceIndex < 0) {
      return { isCommand: false, body: "" };
    }

    const commandMarker = input[firstNonWhitespaceIndex];
    const nextChar = input[firstNonWhitespaceIndex + 1];

    if (
      commandMarker !== "/" ||
      nextChar === "/" ||
      nextChar === "*" ||
      nextChar === " "
    ) {
      return { isCommand: false, body: input.trim() };
    }

    return { isCommand: true, body: input };
  }

  /**
   * 发送入口。
   *
   * 关键决策：
   * - 命令消息保留**原始输入**（含前导 "/"），由主进程按命令语法解析；
   *   普通消息沿用 trim 后的内容，与既有行为一致；
   * - 命令消息的 `mode` 设为 "cmd"，由持久化层 / 渲染层据此区分样式，
   *   并随 runCommand 一并下发给主进程；
   * - 服务器的最终裁决（是否为命令）通过 `runcommand-noty` 事件回传，
   *   由 messageStore 侧反写 user 消息的 `mode`（见 msg.svelte.ts）。
   */
  async function handleSend(content: string, files: string[] = []) {
    if (
      !content.trim() ||
      messageStore.isLoading ||
      messageStore.isReloading ||
      messageStore.isDeleting
    )
      return;

    blurActive();

    // 快速通道：内置 /clear 命令
    if (content.trim() === "/clear") {
      await handleClear();
      return;
    }

    const { isCommand, body } = detectCommand(content);
    const sendMode: "cmd" | null = isCommand ? "cmd" : null;

    const userMsg = messageStore.addMessage({
      role: "user",
      content: body,
      files,
      // 命令消息：在创建时即携带 mode，方便渲染层立即以命令样式展示；
      // 若服务器裁决为非命令，runcommand-noty 会把它改回 null。
      mode: sendMode,
    });

    await messageStore.AIResponse(userMsg, sendMode);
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

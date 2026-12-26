<!-- packages/renderer/src/route/page/fallback/workbench/Workbench.svelte -->
<!-- Agent 对话工作台：唯一主视图 -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { configStore } from "$lib/store/config.svelte";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import type { SearchHit } from "$lib/store/local/search.svelte";
  import { searchStore } from "$lib/store/local/search.svelte";
  import { sessionStore } from "$lib/store/local/session.store.svelte";
  import { eventToCombo } from "$lib/utils/commands/keycode";
  import { detectCommand } from "$lib/utils/str";
  import type { ChatCommandBase as ChatCommand } from "@app/main/types";
  import { tick } from "svelte";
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
   * 2. **搜索热键（chat.search）要在 isEditableTarget 检查之前**处理 ——
   *    用户在输入框里按 chat.search 通常期望"打开搜索"而不是浏览器默认行为；
   *    ChatInput 的 textarea 没有为 chat.search 注册热键，所以会冒泡到这里；
   * 3. **ESC 关闭搜索也要在 isEditableTarget 检查之前** —— 用户明确要求
   *    "只要位于 chat 界面、search input 没有 focus、按 ESC 也应该关搜索"；
   * 4. 落在 input / textarea / contenteditable 的事件：放行给浏览器 / 控件；
   * 5. 录制模式由 `matchCommand` 内部短路。
   *
   * 该 handler 挂在 `<svelte:window onkeydown={handleGlobalKeydown} />`，
   * Svelte 会在组件 unmount 时自动注销监听，无需手写 removeEventListener。
   */
  function handleGlobalKeydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;

    // ESC 关闭搜索（在任何地方生效，只要 search 仍处于打开态）。
    // 与 SearchBar 内 input 的 ESC 分支互补：input 聚焦时由 SearchBar 先接住并
    // preventDefault，事件冒泡到此处会因 defaultPrevented 提前返回，不会重复调用。
    if (event.key === "Escape" && searchStore.isOpen) {
      event.preventDefault();
      searchStore.reset();
      searchStore.close();
      return;
    }

    // 搜索热键（chat.search 由用户配置，默认 Ctrl/Cmd+F 之类）。
    // 已打开：只聚焦 input（不 select，不重置，方便"再看一眼"路径）；
    // 未打开：走 store.open() 触发 SearchBar 挂载并聚焦。
    if (matchCommand(event, "chat.search")) {
      if (!messageStore.hasMessages) return;
      event.preventDefault();
      if (searchStore.isOpen) {
        document.getElementById("search-input")?.focus();
      } else {
        searchStore.open();
      }
      return;
    }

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
   * 搜索命中 → 定位到该 hit。
   *
   * 本轮改：**一次**定位（不再"先 message 顶 → 再 mark 中心"的两段滚动）。
   *
   * 步骤：
   *   1) 展开折叠的 message / trace path（若需要）；
   *   2) await tick()：让 Svelte 把展开后的 DOM 冲刷出来（trace detail 是新节点）；
   *   3) 尝试直接 `scrollToActiveMarkCenter()`：
   *      - 若 active mark 已存在于 DOM（同 message 内或上一轮已渲染）→ **一步滚到位**，直接返回；
   *      - 若返回 false（mark 还没生成，message 还在虚拟窗口外）→ fallback；
   *   4) fallback：`await scrollToMessage(messageId)`（把 message 带进视口 + 稳定高度），
   *      等两帧让 applyAll/applyActiveOnly 生成 mark，再 `scrollToActiveMarkCenter()`。
   *      （这一路的"两次滚动"只在必须由虚拟库先渲染 message 时发生；正常滚动条的
   *         "顶到头→回来" 已由 ChatMessageList 内部 clamp 修复解决，不会再出现。）
   */
  async function locateHit(hit: SearchHit): Promise<void> {
    const messageId = hit.messageId;

    if (messageStore.collapsedMessages[messageId] === true) {
      messageStore.collapsedMessages[messageId] = false;
    }

    // 用户消息因内容长度会被 line-clamp-6 默认折叠；若命中的 mark 落在被裁剪
    // 的那几行上，普通滚动无法让它变可见（mark 仍在 DOM，但 getBoundingClientRect
    // 落在 overflow:hidden 的裁剪区外）。这里对 user 消息无条件置 true：
    // 短内容在 UserMessage 内部 `!isLongContent || contentExpanded` 始终为
    // showFullContent，不受影响；只有真正被折叠的长内容才会展开。
    const targetMsg = messageStore.messages.find((m) => m.id === messageId);
    if (targetMsg?.role === "user") {
      messageStore.contentExpandedMessages[messageId] = true;
    }

    if (hit.kind === "trace" && hit.traceNodeId) {
      searchStore.expandTracePath(hit.traceNodeId, hit.traceAncestors);
    }

    await tick();

    // 一步到位：mark 已在 DOM（同 message 内、trace 已展开）
    if (chatList?.scrollToActiveMarkCenter()) return;

    // Fallback：虚拟库还没把 message 渲染进视口 → 先带进视口 → 再 center
    await chatList?.scrollToMessage(messageId);
    await tick();
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === "undefined") {
        resolve();
        return;
      }
      requestAnimationFrame(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === "undefined") {
        resolve();
        return;
      }
      requestAnimationFrame(() => resolve());
    });
    chatList?.scrollToActiveMarkCenter();
  }

  /**
   * 搜索导航 effect：activeHit（内容）+ navigateTick（时间）双判据。
   *
   * 为何需要 navigateTick：
   *   - 当 hitCount === 1 时，next/prev 都会把 validActiveIndex 归一为 0，
   *     activeHit 对象本身没变（同一 hit）；用 activeHit 判断"是否变化"会漏掉；
   *   - 用 navigateTick 递增作为"用户明确请求导航"信号 —— 只要点 next/prev
   *     就再次执行 locateHit（哪怕定位到同一 hit，也回滚到该 hit 的顶部）。
   */
  let prevHitKey: string | null = null;
  let prevNaviTick = 0;

  $effect(() => {
    const hit = searchStore.activeHit;
    const naviTick = searchStore.navigateTick;

    if (!hit) {
      prevHitKey = null;
      prevNaviTick = naviTick;
      return;
    }

    const key = `${hit.messageId}|${hit.kind}|${hit.traceNodeId ?? ""}|${hit.offset}`;
    const hitChanged = key !== prevHitKey;
    const naviChanged = naviTick !== prevNaviTick;

    prevHitKey = key;
    prevNaviTick = naviTick;

    if (!hitChanged && !naviChanged) return;

    // 不要 await（$effect 回调不能 async），走 void Promise 路径
    void locateHit(hit).catch((err) => {
      console.warn("[Workbench] locateHit failed", err);
    });
  });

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

<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/ChatInput.svelte -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { configStore } from "$lib/store/config.svelte";
  import { commandsStore } from "$lib/store/local/commands.store.svelte";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { safeApi } from "$lib/utils/api";
  import { eventToCombo, formatCombo } from "$lib/utils/commands/keycode";
  import type { ChatCommandBase as ChatCommand } from "@app/main/types";
  import {
    IconLoader2,
    IconPlayerStopFilled,
    IconSend,
  } from "@tabler/icons-svelte";
  import { onMount, tick } from "svelte";
  import AttachmentMenu from "./AttachmentMenu.svelte";
  import ChatCommandMenu from "./ChatCommandMenu.svelte";
  import ChatInputToolbar from "./ChatInputToolbar.svelte";
  import PermissionPicker from "./PermissionPicker.svelte";
  import PickerMenu from "./PickerMenu.svelte";

  // "model" 纳入同一互斥管理器：任意时刻最多展开一个浮层。
  type OpenMenu = null | "attachments" | "tools" | "skills" | "model";

  const SLASH = "/".charCodeAt(0);

  let {
    placeholder,
    onSend = () => {},
    onCommand = () => {},
    onRecord = () => {},
    onNewSession = () => {},
  }: {
    placeholder?: string;
    /**
     * 发送时回传文本内容与附件完整路径。
     * tools/skills 的唯一真源是 messageStore.selectedTools/selectedSkills，
     * 由 messageStore 内部在 AIResponse 启动时直接读取，不再经由此回调透传。
     */
    onSend?: (content: string, files: string[]) => void;
    onCommand?: (cmd: ChatCommand) => void;
    onRecord?: () => void;
    /**
     * `chat.newsession` 热键命中时触发。
     * 默认 no-op —— 由业务侧（Workbench）注入实际的新会话创建逻辑。
     */
    onNewSession?: () => void;
  } = $props();

  let textarea = $state<HTMLTextAreaElement>();
  let showCommands = $state(false);
  let selectedIndex = $state(0);
  let isComposing = $state(false);
  let hasContent = $state(false);
  /** textarea 是否处于聚焦态：用于"未聚焦时的开始对话提示" */
  let isFocused = $state(false);
  /** 外援过滤词：始终是首行，不是整段文本 */
  let commandQuery = $state("");

  // 菜单互斥：同一时刻最多展开一个（附件 / 工具 / 技能 / 模型）
  let openMenu = $state<OpenMenu>(null);

  // 用户在发送动作后、本次 sending 转换为 false 的瞬间是否应被动恢复焦点
  let shouldRefocusAfterSend = $state(false);

  /** 仅维护文件完整路径队列，不持有文件对象 */
  let files = $state<string[]>([]);

  let commands = $derived(commandsStore.commands);
  let hasCommands = $derived(commands.length > 0);
  let filtered = $derived(
    showCommands ? commandsStore.filter(commandQuery) : [],
  );
  let sending = $derived(messageStore.isLoading);
  let reloading = $derived(messageStore.isReloading);
  let aborting = $derived(messageStore.isAborting);
  let deleting = $derived(messageStore.isDeleting);
  let disabled = $derived(sending || reloading || deleting);

  /**
   * 权限按钮的禁用条件独立于「发送」：
   *  - `sending` 表示 AI 正在生成，用户此刻调整权限以影响后续轮次是合理诉求；
   *  - 仅在 `reloading` / `deleting` 这类会话级阻塞操作期间短暂禁用，
   *    避免写到错误的项目上下文。
   */
  let permissionDisabled = $derived(reloading || deleting);

  let slashDisabled = $derived(disabled || !hasCommands);
  let slashTitle = $derived(!hasCommands ? "当前团队未提供外援" : "外援");
  let canSend = $derived(hasContent && !disabled);

  /**
   * `chat.begin` 热键（用于"未聚焦提示 + 聚焦"）。
   * 多条热键的约定与 `chat.send` 一致：展示时取第一条，
   * 实际匹配交给 `findCommandByHotkey`。
   */
  let beginHotkey = $derived.by(() => {
    const hotkeyStr = configStore.keybinding.getHotkeyForCommand("chat.begin");
    if (!hotkeyStr) return null;
    return hotkeyStr.split(",")[0]?.trim() || null;
  });

  /**
   * 占位符派生：优先遵循调用方传入的 placeholder；
   * 未聚焦 + 空输入时优先提示"开始对话"入口；
   * 否则根据 `chat.send` 热键自动生成提示。
   *
   * 因为读取 `configStore.keybinding.getHotkeyForCommand` 会访问其 $state，
   * 此 $derived 会随快捷键变更自动刷新。
   */
  let effectivePlaceholder = $derived.by(() => {
    if (reloading) return "正在同步会话…";
    if (deleting) return "正在删除消息…";

    if (aborting) return "正在终止任务…";
    if (sending) return "工作中...(点击右下角按钮可停止任务)";

    if (placeholder) return placeholder;

    // 未聚焦 + 空输入：展示"开始对话"入口（热键 / 点击均可）
    if (!isFocused && !hasContent) {
      if (beginHotkey)
        return `按 ${formatCombo(beginHotkey)} 开始对话(或点击此处)`;
      return "未设置开始热键 · 点击此处开始对话";
    }

    const hotkeyStr = configStore.keybinding.getHotkeyForCommand("chat.send");
    if (!hotkeyStr) return "Enter 换行（未配置发送热键）";

    const firstCombo = hotkeyStr.split(",")[0]?.trim();
    if (!firstCombo) return "Enter 换行（未配置发送热键）";

    // 单键 Enter：约定为"Enter 发送 + Shift+Enter 换行"（Shift+Enter 会走浏览器默认换行）
    if (firstCombo === "return") {
      return "Enter 发送，Shift+Enter 换行";
    }
    return `Enter 换行，${formatCombo(firstCombo)} 发送`;
  });

  function handleFocus() {
    isFocused = true;
  }

  function handleBlur() {
    isFocused = false;
  }

  /**
   * 从原生 textarea 同步出组件内部需要的少量状态。
   *
   * 性能约束：
   * - 组合（IME）期间不调用，只由 compositionend 触发一次；
   * - 外援只认首行，首字符不是 "/" 时立即返回，
   *   避免对超长正文做换行扫描或整段切片；
   * - 首行出现空格，即认为已进入参数书写阶段：命令名至此结束，
   *   不再属于候选菜单的语义范围，直接关闭菜单。
   *
   * 副作用：把 textarea.value 镜像到 messageStore.inputDraft。
   * 这是唯一一处写入；所有改变 textarea.value 的入口（用户输入 /
   * selectCommand / openCommands / resetInput 的 reset）都会经过这里
   * 或被显式同步，从而保证草稿在 store 中始终最新。
   */
  function syncInputState() {
    if (!textarea) {
      hasContent = false;
      commandQuery = "";
      showCommands = false;
      return;
    }

    const nextValue = textarea.value;
    // 幂等 setter：值不变时 store 短路，不触发响应式更新。
    messageStore.setInputDraft(nextValue);
    hasContent = nextValue.trim().length > 0;

    if (nextValue.charCodeAt(0) !== SLASH) {
      commandQuery = "";
      showCommands = false;
      adjustHeight(hasContent);
      return;
    }

    const lineEnd = nextValue.indexOf("\n");
    const firstLine = lineEnd === -1 ? nextValue : nextValue.slice(0, lineEnd);

    // 命令名内不允许空格，出现空格即视为进入参数书写阶段，
    // 关闭候选菜单，避免把 "无匹配" 误报成 "项目无命令"。
    if (firstLine.indexOf(" ") !== -1) {
      commandQuery = "";
      showCommands = false;
      adjustHeight(hasContent);
      return;
    }

    commandQuery = firstLine;
    showCommands = true;
    selectedIndex = 0;
    openMenu = null;
    adjustHeight(hasContent);
  }

  function handleInput() {
    // IME 组合期间只允许浏览器维护原生 textarea，
    // 不把未确认的拼音串同步进 Svelte 状态（也不写入 store，避免草稿位
    // 短暂闪现拼音串）。组合结束后由 compositionend 触发一次同步。
    if (isComposing) return;
    syncInputState();
  }

  function handleCompositionStart() {
    isComposing = true;
  }

  function handleCompositionEnd() {
    isComposing = false;
    syncInputState();
  }

  async function openFilePicker() {
    if (disabled) return;
    let picked: string[];
    picked = await safeApi().system.openFile({
      title: "选择附件文件",
      buttonLabel: "添加",
      multi: true,
    });
    if (!picked || picked.length === 0) return;
    mergeFiles(picked);
    openMenu = "attachments";
  }

  function mergeFiles(picked: string[]) {
    if (picked.length === 0) return;
    const next = [...files];
    for (const file of picked) {
      if (file && !next.includes(file)) next.push(file);
    }
    files = next;
  }

  function handleAttachClick() {
    if (disabled) return;
    showCommands = false;
    if (files.length === 0) {
      openMenu = null;
      void openFilePicker();
    } else {
      openMenu = openMenu === "attachments" ? null : "attachments";
    }
  }

  function toggleMenu(menu: Exclude<OpenMenu, null>) {
    if (disabled) return;
    showCommands = false;
    openMenu = openMenu === menu ? null : menu;
  }

  function closeMenu() {
    openMenu = null;
  }

  function removeFile(path: string) {
    files = files.filter((file) => file !== path);
    if (files.length === 0 && openMenu === "attachments") openMenu = null;
  }

  function clearFiles() {
    files = [];
    openMenu = null;
  }

  $effect(() => {
    if (disabled) {
      showCommands = false;
      openMenu = null;
    }
  });

  /**
   * 未聚焦状态下，按下 `chat.begin` 热键 → 主动聚焦输入框。
   *
   * 设计要点：
   * - 仅在输入框未聚焦时生效（已聚焦时用户可直接输入，无需再聚焦）；
   * - 全局 keydown 需跳过其它可编辑控件，避免抢占别处输入；
   * - 尊重 `event.defaultPrevented`，不与子/父层已有处理器抢同一次事件；
   * - 热键录制期间由 `isComboForCmd` 内部短路，避免与设置页冲突。
   */
  $effect(() => {
    if (typeof window === "undefined") return;

    const onWindowKeydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (disabled) return;
      if (isFocused) return;
      if (isEditableTarget(event.target)) return;
      if (!isComboForCmd(event, "chat.begin")) return;
      event.preventDefault();
      textarea?.focus();
    };

    window.addEventListener("keydown", onWindowKeydown);
    return () => window.removeEventListener("keydown", onWindowKeydown);
  });

  function resetInput() {
    if (textarea) {
      textarea.value = "";
      textarea.style.height = "auto";
    }
    hasContent = false;
    commandQuery = "";
    showCommands = false;
    selectedIndex = 0;
    // 发送成功 / 用户主动"清空"命令时，草稿已消费完毕，同步清掉 store。
    // 单独一次调用，避免再走 syncInputState 产生冗余计算。
    messageStore.clearInputDraft();
  }

  function send() {
    if (!textarea || !canSend) return;

    const content = textarea.value;
    if (!content.trim()) return;

    showCommands = false;
    openMenu = null;
    shouldRefocusAfterSend = true;

    const outgoingFiles = files.slice();
    onSend(content, outgoingFiles);

    files = [];
    // 工具/技能选择保持原样，不自动清空（由用户/业务显式清理）。
    resetInput();
  }

  async function stop() {
    await messageStore.abort();
  }

  $effect(() => {
    if (sending || !shouldRefocusAfterSend) return;
    shouldRefocusAfterSend = false;
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    if (!active || active === document.body) {
      textarea?.focus();
    }
  });

  /**
   * 挂载：聚焦 + 从 messageStore.inputDraft 回填草稿。
   *
   * 回填场景（本特性的核心目的）：
   *   - 用户在 ChatInput 输入了草稿 → 切路由到设置页（ChatInput 卸载）→ 返回（ChatInput 重新挂载）；
   *   - 用户切换了 session 再切回来（极简路径下组件同样可能重挂载）；
   *   - 触发 Svelte 的虚拟化/条件渲染导致 ChatInput 卸载后重载。
   * 此时 textarea.value 为空，但 store.inputDraft 仍保留用户上次的输入。
   * 把 store 读回 DOM，并跑一次 syncInputState 让 hasContent/commandQuery/
   * showCommands 等派生状态与内容一致。
   *
   * 若 store 为空则不写 DOM —— textarea 初始 value 本就是空，避免多余
   * 赋值干扰 IME 或光标。
   */
  onMount(() => {
    textarea?.focus();
    if (textarea && messageStore.inputDraft) {
      textarea.value = messageStore.inputDraft;
      syncInputState();
    }
  });

  function adjustHeight(hasText = hasContent) {
    if (!textarea) return;
    textarea.style.height = "auto";
    if (!hasText) return;
    textarea.style.height = Math.min(textarea.scrollHeight, 200) + "px";
  }

  function focusAtEnd() {
    tick().then(() => {
      textarea?.focus();
      if (!textarea) return;
      const end = textarea.value.length;
      textarea.selectionStart = textarea.selectionEnd = end;
      adjustHeight(true);
    });
  }

  function selectCommand(cmd: ChatCommand) {
    showCommands = false;
    commandQuery = "";

    if (cmd.id === "clear") {
      resetInput();
      onCommand(cmd);
      return;
    }

    if (!textarea) {
      onCommand(cmd);
      return;
    }

    textarea.value = cmd.label + " ";
    // 该路径直接写 DOM，不走 syncInputState；这里手动同步 store 保持草稿一致。
    messageStore.setInputDraft(textarea.value);
    hasContent = true;
    onCommand(cmd);
    focusAtEnd();
  }

  function openCommands() {
    if (disabled || !hasCommands || !textarea) return;

    openMenu = null;
    textarea.value = "/";
    // syncInputState 会把 "/" 同步到 messageStore.inputDraft。
    syncInputState();
    focusAtEnd();
  }

  /**
   * 判断事件目标是否为可编辑控件（INPUT / TEXTAREA / contenteditable）。
   * 用于全局监听时避让其它输入控件。
   */
  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
  }

  /**
   * 判断当前键事件是否命中指定命令的快捷键。
   * - 录制中：直接跳过，避免用户在设置页改动时被聊天热键干扰；
   * - 通过 `findCommandByHotkey` 反查，保证与配置中心一致。
   */
  function isComboForCmd(event: KeyboardEvent, cmdId: string): boolean {
    if (configStore.keybinding.isRecording) return false;
    const combo = eventToCombo(event);
    if (!combo) return false;
    return configStore.keybinding.findCommandByHotkey(combo) === cmdId;
  }

  function handleKeydown(event: KeyboardEvent) {
    if (disabled) {
      event.preventDefault();
      return;
    }
    // IME 组合中按 Enter 视为输入结束，不触发送
    if (isComposing && event.key === "Enter") return;

    // 命令菜单交互优先
    if (showCommands) {
      if (filtered.length > 0) {
        if (event.key === "ArrowDown") {
          event.preventDefault();
          selectedIndex = (selectedIndex + 1) % filtered.length;
          return;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          selectedIndex =
            selectedIndex === 0 ? filtered.length - 1 : selectedIndex - 1;
          return;
        }
        // 仅"纯 Enter"（不带任何修饰键）视为确认选择命令。
        // 带修饰键（Ctrl/Meta/Alt/Shift）的组合继续下放给
        // chat.send / chat.newsession 处理，避免 macOS 上 ⌘Enter 等
        // 被命令菜单抢先消费后再也无法触发送。
        if (
          event.key === "Enter" &&
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          event.preventDefault();
          const cmd = filtered[selectedIndex];
          if (cmd) selectCommand(cmd);
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        showCommands = false;
        return;
      }
    }

    // local 热键：发送消息（由 configStore.keybinding 决定，默认 ctrl+return）。
    // 绑定单键 return 时，Shift+Enter 的 combo 为 shift+return，不命中，走浏览器默认换行。
    if (isComboForCmd(event, "chat.send")) {
      event.preventDefault();
      send();
      return;
    }

    // local 热键：新建会话（默认 no-op，由业务侧注入 onNewSession 填充）。
    // 放在 send 之后，避免用户若把两条命令绑到同一 combo 时误触发新会话。
    if (isComboForCmd(event, "chat.newsession")) {
      event.preventDefault();
      onNewSession();
      return;
    }

    // 其余按键保持浏览器默认（Enter 换行）并继续向上冒泡。
    // 注意：全局热键层（Workbench.handleGlobalKeydown）会忽略可编辑目标，
    // textarea 内未特化的修饰键组合不会触发全局命令——这与"输入优先"的
    // 默认预期一致；如需在输入区内触发更多全局命令，应像 newsession 一样
    // 在此特化。
  }
</script>

<!--
  输入区不再承载于"底座 card"上：移除 border-t / bg-muted/20 / 统一 p-3，
  改为裸容器 px-3 pb-3 pt-2 —— input box 直接落在消息区域下方。
  用户识别输入区依靠 input box 自身：
    · rounded-2xl border border-input bg-card shadow-sm
    · focus-within 时 border-primary + ring
    · textarea 与 toolbar 之间的 border-t divider
  `relative` 保留，作为 AttachmentMenu / PickerMenu / ChatCommandMenu / ChatModelPicker 的定位锚点；
  `shrink-0` 保留，避免在 flex 纵向布局下被消息区域"压扁"。
-->
<div class="relative shrink-0 px-3 pb-3 pt-2">
  {#if showCommands && !disabled}
    {#if filtered.length > 0}
      <ChatCommandMenu
        commands={filtered}
        {selectedIndex}
        onSelect={selectCommand}
      />
    {:else if hasCommands}
      <div
        class="absolute bottom-full left-0 right-0 z-20 mb-2 rounded-lg border border-border bg-popover px-3 py-2 text-xs leading-relaxed text-muted-foreground shadow-lg"
        role="note"
      >
        没有匹配的外援。继续输入以筛选，或按
        <span class="font-mono text-foreground">Esc</span>
        关闭提示。
      </div>
    {:else}
      <div
        class="absolute bottom-full left-0 right-0 z-20 mb-2 rounded-lg border border-border bg-popover px-3 py-2 text-xs leading-relaxed text-muted-foreground shadow-lg"
        role="note"
      >
        当前项目未提供外援。以
        <span class="font-mono text-foreground">/</span>
        开头的内容会被解释为呼叫外援，如不确定请勿以
        <span class="font-mono text-foreground">/</span>
        开头。
      </div>
    {/if}
  {/if}

  {#if openMenu === "attachments" && files.length > 0 && !disabled}
    <AttachmentMenu
      {files}
      onRemove={removeFile}
      onAdd={() => void openFilePicker()}
      onClearAll={clearFiles}
      onClose={closeMenu}
    />
  {/if}

  {#if openMenu === "tools" && !disabled}
    <PickerMenu
      kind="tools"
      bind:selectedItems={messageStore.selectedTools}
      builtinItems={messageStore.builtinTools}
      onClose={closeMenu}
      onChange={(items) => messageStore.persistSelected("tools", items)}
    />
  {/if}

  {#if openMenu === "skills" && !disabled}
    <PickerMenu
      kind="skills"
      bind:selectedItems={messageStore.selectedSkills}
      emptyLabel="没有匹配的技能，试试调整筛选词"
      onClose={closeMenu}
      onChange={(items) => messageStore.persistSelected("skills", items)}
    />
  {/if}

  <div
    class="rounded-2xl border border-input bg-card shadow-sm transition-all duration-200 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 {disabled
      ? 'opacity-60'
      : ''}"
  >
    <textarea
      bind:this={textarea}
      id="chat-input"
      oninput={handleInput}
      onkeydown={handleKeydown}
      oncompositionstart={handleCompositionStart}
      oncompositionend={handleCompositionEnd}
      onfocus={handleFocus}
      onblur={handleBlur}
      placeholder={effectivePlaceholder}
      rows="1"
      {disabled}
      class="chat-textarea max-h-50 w-full resize-none overflow-y-auto bg-transparent px-4 py-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none disabled:cursor-not-allowed"
      aria-label="消息输入框"></textarea>

    <div
      class="flex items-center justify-between border-t border-border/50 px-2 py-1.5"
    >
      <ChatInputToolbar
        filesCount={files.length}
        toolsCount={messageStore.selectedTools.length}
        skillsCount={messageStore.selectedSkills.length}
        {openMenu}
        {disabled}
        commandsDisabled={slashDisabled}
        commandsTitle={slashTitle}
        onAttachClick={handleAttachClick}
        onToolsClick={() => toggleMenu("tools")}
        onSkillsClick={() => toggleMenu("skills")}
        onRecordClick={() => !disabled && onRecord()}
        onCommandsClick={openCommands}
      />

      <div class="flex items-center gap-1.5">
        <!--
          权限按钮以 project.approval 为唯一真源（messageStore 内部管理，
          随 project:loaded / project:closed 自动重载 / 重置）。
          PermissionPicker 通过 messageStore.setApproval 完成持久化 —— 这里
          不再有 configStore.setConfig("permit", ...) 的历史残留。
          permissionDisabled 不含 sending：发送后仍可调整权限，作为下一轮生效。
        -->
        <PermissionPicker disabled={permissionDisabled} />

        <Button
          size="sm"
          class="group size-9 shrink-0 rounded-xl p-0 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-xl active:translate-y-0 active:scale-95 disabled:hover:translate-y-0 disabled:active:scale-100"
          onclick={sending ? stop : send}
          disabled={sending ? aborting : !canSend}
          aria-label={aborting ? "终止中" : sending ? "停止生成" : "发送消息"}
          title={aborting ? "终止中…" : sending ? "停止生成" : "发送"}
        >
          {#if aborting}
            <IconLoader2
              size={18}
              stroke={1.5}
              class="animate-spin transition-transform duration-200 group-active:scale-110"
            />
          {:else if sending}
            <IconPlayerStopFilled
              size={16}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {:else}
            <IconSend
              size={18}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {/if}
        </Button>
      </div>
    </div>
  </div>
</div>

<style>
  .chat-textarea {
    scrollbar-width: thin;
    scrollbar-color: hsl(var(--muted-foreground) / 0.3) transparent;
  }
  .chat-textarea::-webkit-scrollbar {
    width: 6px;
  }
  .chat-textarea::-webkit-scrollbar-track {
    background: transparent;
  }
  .chat-textarea::-webkit-scrollbar-thumb {
    background-color: hsl(var(--muted-foreground) / 0.3);
    border-radius: 12px;
  }
</style>

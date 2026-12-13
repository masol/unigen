<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import * as Tabs from "$lib/components/ui/tabs/index.js";
  import { configStore } from "$lib/store/config.svelte";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { pacStore } from "$lib/store/ui/pac.svelte";
  import { mcpCatalog, type McpCatalogItem } from "$lib/utils/mcp-catalog";
  import type { PacFrontMatter, PacToolConfig } from "@app/main/types";
  import { onMount } from "svelte";
  import {
    buildArrayPatch,
    buildStringArrayPatch,
    readStringArray,
    type PacMetaDialogCommonProps,
  } from "../pac-meta-dialog-utils";
  import {
    createAgentsSource,
    createSkillsSource,
    createToolsSource,
    normalizeAgentPath,
    type PickerItem,
    type PickerSource,
  } from "./pac-meta-tools-store.svelte";
  import PacMetaPickerPanel from "./PacMetaPickerPanel.svelte";

  let { value, onClose, onCancel }: PacMetaDialogCommonProps = $props();

  type TabId = "agents" | "tools" | "skills";
  type BuiltinTool = Extract<PacToolConfig, { type: "builtin" }>;

  // svelte-ignore state_referenced_locally
  const initialTools: PacToolConfig[] = Array.isArray(value.tools)
    ? [...value.tools]
    : [];

  // svelte-ignore state_referenced_locally
  const initialSkills = readStringArray(value, "skills");

  const currentPath = pacStore.doc?.path ?? "";

  /**
   * 读取 "注入整个 MCP 服务器" 的工具声明。
   *
   * 规范格式（由 PACC 编译期识别，用于批量注入）：
   *   - 单个服务器的全部工具：`{ type: "builtin", id: "mcp:<serverId>:*" }`
   *   - 所有服务器的全部工具：`{ type: "builtin", id: "mcp:*:*" }`
   *   `mcp:` 前缀是编译器区分"MCP 批量引用"与"普通全局工具"的标记，
   *   必须保留。具体单工具（`mcp:<fn>` / `mcp::<serverId>::<name>` /
   *   `mcpq:<serverId>:<regex>`）不以 `:*` 结尾，不在此处理。
   *
   * 返回规范 id（trunc 后），非规范声明一律视为普通 builtin 交给后端校验。
   */
  function readMcpAllId(tool: PacToolConfig): string | undefined {
    if (tool.type !== "builtin") return undefined;
    if (typeof tool.id !== "string") return undefined;
    const id = tool.id.trim();
    if (!id.startsWith("mcp:") || !id.endsWith(":*")) return undefined;
    const serverId = id.slice(4, -2);
    if (!serverId) return undefined;
    return id;
  }

  const initialBuiltinToolIds = initialTools
    .filter((tool): tool is BuiltinTool => tool.type === "builtin")
    .filter((tool) => readMcpAllId(tool) === undefined)
    .map((tool) => tool.id);

  const initialAgentPaths = initialTools
    .filter(
      (tool): tool is Extract<PacToolConfig, { type: "agent" }> =>
        tool.type === "agent",
    )
    .map((tool) => normalizeAgentPath(currentPath, tool.path));

  const initialMcpIds: string[] = (() => {
    const out: string[] = [];
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const seen = new Set<string>();
    for (const tool of initialTools) {
      const key = readMcpAllId(tool);
      if (key && !seen.has(key)) {
        seen.add(key);
        out.push(key);
      }
    }
    return out;
  })();

  let selectedSkills = $state<string[]>([...initialSkills]);
  let selectedBuiltinToolIds = $state<string[]>([...initialBuiltinToolIds]);
  let selectedAgentPaths = $state<string[]>([...initialAgentPaths]);
  let selectedMcpIds = $state<string[]>([...initialMcpIds]);

  const agentsSource = createAgentsSource(currentPath);
  const toolsSource = createToolsSource();
  const skillsSource = createSkillsSource();

  const sourceByTab: Record<TabId, PickerSource> = {
    agents: agentsSource,
    tools: toolsSource,
    skills: skillsSource,
  };

  let activeTab = $state<TabId>("agents");
  let catalogItems = $state<McpCatalogItem[]>([]);

  function joinDescription(parts: Array<string | undefined>): string {
    return parts
      .filter((part): part is string => Boolean(part?.trim()))
      .join(" · ");
  }

  /**
   * MCP 服务器全量列表。
   *
   * 这里是“库”的语义，不是“当前可用项”的语义：
   *   - 已配置但禁用的 MCP 仍然展示，使用时由 ensureServer 自动启用；
   *   - catalog 中存在但尚未配置的 MCP 也展示，使用时自动配置；
   *   - 选中后以 `mcp:<serverId>:*` 参与状态管理，写入文件即
   *     `{ type: "builtin", id: "mcp:<serverId>:*" }`。
   */
  let mcpServerItems = $derived.by<PickerItem[]>(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const byId = new Map<string, PickerItem>();

    for (const server of configStore.mcpServers) {
      if (!server) continue;

      const serverId = server.id?.trim();
      if (!serverId) continue;

      const id = `mcp:${serverId}:*`;
      const enabled = server.enabled !== false;
      const transport = server.transport;
      const transportText =
        transport.type === "stdio"
          ? transport.command
            ? `stdio · ${transport.command}`
            : "stdio"
          : transport.url
            ? `${transport.type.toUpperCase()} · ${transport.url}`
            : transport.type.toUpperCase();

      byId.set(id, {
        id,
        name: server.name?.trim() || serverId,
        description: joinDescription([
          "MCP 全量工具",
          enabled ? undefined : "已禁用（使用时将自动启用）",
          transportText,
        ]),
      });
    }

    for (const entry of catalogItems) {
      const serverId = entry.id.trim();
      if (!serverId) continue;

      const id = `mcp:${serverId}:*`;
      if (byId.has(id)) continue;

      byId.set(id, {
        id,
        name: entry.name?.trim() || serverId,
        description: joinDescription([
          "MCP 全量工具",
          entry.description,
          "预置服务（使用时自动配置）",
        ]),
      });
    }

    return Array.from(byId.values()).sort((a, b) =>
      (a.name ?? a.id).localeCompare(b.name ?? b.id),
    );
  });

  let builtinTools = $derived.by<PickerItem[]>(() => {
    return (messageStore.builtinTools ?? []).map((tool) => ({
      id: tool.id,
      name: tool.name,
      description: tool.description,
    }));
  });

  let totalCount = $derived(
    selectedAgentPaths.length +
      selectedBuiltinToolIds.length +
      selectedMcpIds.length +
      selectedSkills.length,
  );

  let agentsCount = $derived(selectedAgentPaths.length);
  let toolsCount = $derived(
    selectedBuiltinToolIds.length + selectedMcpIds.length,
  );
  let skillsCount = $derived(selectedSkills.length);

  /**
   * 顺序无关的集合比较。
   *
   * 原生 `Set`（非 `$state`）：调用点已在 `$derived` 读取链路上，
   * 响应式依赖由入参数组本身维持。
   */
  function setsEqual(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    const set = new Set(a);
    for (const item of b) {
      if (!set.has(item)) return false;
    }
    return true;
  }

  let hasChanges = $derived(
    !setsEqual(initialSkills, selectedSkills) ||
      !setsEqual(initialBuiltinToolIds, selectedBuiltinToolIds) ||
      !setsEqual(initialMcpIds, selectedMcpIds) ||
      !setsEqual(initialAgentPaths, selectedAgentPaths),
  );

  function ensureLoaded(tab: TabId): void {
    const source = sourceByTab[tab];
    if (source.loadedOnce || source.loading) return;
    void source.reload();
  }

  function handleTabChange(next: string): void {
    const tab = next as TabId;
    if (tab === activeTab) return;
    activeTab = tab;
    ensureLoaded(tab);
  }

  function toggle(list: string[], id: string): string[] {
    return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
  }

  function toggleAgent(path: string): void {
    selectedAgentPaths = toggle(selectedAgentPaths, path);
  }

  function toggleBuiltinTool(id: string): void {
    selectedBuiltinToolIds = toggle(selectedBuiltinToolIds, id);
  }

  function toggleMcp(id: string): void {
    selectedMcpIds = toggle(selectedMcpIds, id);
  }

  function toggleSkill(id: string): void {
    selectedSkills = toggle(selectedSkills, id);
  }

  /**
   * 用当前选择重建 `tools` 数组。
   *
   * 结构：
   *   1. 遍历 `initialTools`，受控项（builtin / agent / MCP 全量）按选择状态
   *      决定保留或删除，非受控项（search / mcp_local / 已内联的单工具 MCP）
   *      原样保留；
   *   2. 尾部拼接本次新增的选择（已存在则不重复）；
   *   3. MCP 全量统一以 `mcp:<serverId>:*` 写入 `{ type: "builtin" }`，
   *      与 PACC 编译期识别的批量引用格式一致；`alias` 等透传字段保留。
   */
  function buildTools(): PacToolConfig[] {
    const result: PacToolConfig[] = [];
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const usedBuiltin = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const usedAgent = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const usedMcpAll = new Set<string>();

    for (const tool of initialTools) {
      if (tool.type === "builtin") {
        const mcpKey = readMcpAllId(tool);
        if (mcpKey) {
          // MCP 全量：由 selectedMcpIds 控制；id 写回规范值（trim 后）
          if (selectedMcpIds.includes(mcpKey) && !usedMcpAll.has(mcpKey)) {
            usedMcpAll.add(mcpKey);
            result.push({ ...tool, id: mcpKey });
          }
        } else if (
          selectedBuiltinToolIds.includes(tool.id) &&
          !usedBuiltin.has(tool.id)
        ) {
          usedBuiltin.add(tool.id);
          result.push(tool);
        }
      } else if (tool.type === "agent") {
        const path = normalizeAgentPath(currentPath, tool.path);
        if (selectedAgentPaths.includes(path) && !usedAgent.has(path)) {
          usedAgent.add(path);
          result.push({ ...tool, path });
        }
      } else {
        // search / mcp_local 等非受控声明原样保留
        result.push(tool);
      }
    }

    for (const id of selectedBuiltinToolIds) {
      if (usedBuiltin.has(id)) continue;
      usedBuiltin.add(id);
      result.push({ type: "builtin", id });
    }

    for (const path of selectedAgentPaths) {
      if (usedAgent.has(path)) continue;
      usedAgent.add(path);
      result.push({ type: "agent", path });
    }

    for (const fullId of selectedMcpIds) {
      if (usedMcpAll.has(fullId)) continue;
      usedMcpAll.add(fullId);
      // fullId 已是 `mcp:<serverId>:*`，含 `mcp:` 前缀，直接写入
      result.push({ type: "builtin", id: fullId });
    }

    return result;
  }

  function save(): void {
    const tools = buildTools();

    const patch: Partial<PacFrontMatter> = {
      skills: buildStringArrayPatch(value.skills, selectedSkills),
      tools: buildArrayPatch(value.tools, tools) as PacToolConfig[] | undefined,
    };

    onClose?.(patch);
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      onCancel?.();
    } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && hasChanges) {
      save();
    }
  }

  onMount(() => {
    let disposed = false;

    ensureLoaded(activeTab);

    void mcpCatalog
      .load()
      .then((catalog) => {
        if (disposed) return;
        catalogItems = [...catalog];
      })
      .catch((err) => {
        if (disposed) return;
        console.warn("[PacMetaToolsDialog] 加载 MCP 目录失败", err);
      });

    window.addEventListener("keydown", handleKeydown);
    return () => {
      disposed = true;
      for (const source of Object.values(sourceByTab)) source.dispose();
      window.removeEventListener("keydown", handleKeydown);
    };
  });
</script>

{#snippet badge(count: number)}
  {#if count > 0}
    <span
      class="ml-1.5 inline-flex items-center justify-center rounded-md bg-primary/10 px-1.5 py-px text-[10px] font-medium tabular-nums text-primary"
    >
      {count}
    </span>
  {/if}
{/snippet}

<div class="space-y-5 p-6">
  <header class="space-y-1.5">
    <div class="flex items-center gap-2">
      <h2 class="text-lg font-medium">AI装备栏</h2>
      {#if totalCount > 0}
        <span
          class="rounded-md bg-primary/10 px-2 py-0.5 text-sm font-medium tabular-nums text-primary"
        >
          已选 {totalCount}
        </span>
      {/if}
    </div>
    <p class="text-sm text-muted-foreground leading-relaxed">
      勾选 Agent 可用的技能、工具、子 Agent。其他类型的工具声明（如 search /
      mcp_local）会原样保留。
    </p>
  </header>

  <div class="min-h-105">
    <Tabs.Root value={activeTab} onValueChange={handleTabChange}>
      <Tabs.List class="grid w-full grid-cols-3">
        <Tabs.Trigger value="agents">
          Agent{@render badge(agentsCount)}
        </Tabs.Trigger>
        <Tabs.Trigger value="tools">
          工具{@render badge(toolsCount)}
        </Tabs.Trigger>
        <Tabs.Trigger value="skills">
          技能{@render badge(skillsCount)}
        </Tabs.Trigger>
      </Tabs.List>

      <Tabs.Content value="agents" class="mt-4 animate-fade-in">
        <PacMetaPickerPanel
          source={agentsSource}
          selectedIds={selectedAgentPaths}
          toggleFn={toggleAgent}
          placeholder="筛选 Agent…"
          emptyLabel="没有找到可用的 Agent 文件。"
        />
      </Tabs.Content>

      <Tabs.Content value="tools" class="mt-4 animate-fade-in">
        <PacMetaPickerPanel
          source={toolsSource}
          selectedIds={selectedBuiltinToolIds}
          builtinItems={builtinTools}
          mcpItems={mcpServerItems}
          mcpSelectedIds={selectedMcpIds}
          toggleFn={toggleBuiltinTool}
          toggleMcpFn={toggleMcp}
          placeholder="筛选工具…"
          emptyLabel="没有匹配的工具,试试调整筛选词。"
        />
      </Tabs.Content>

      <Tabs.Content value="skills" class="mt-4 animate-fade-in">
        <PacMetaPickerPanel
          source={skillsSource}
          selectedIds={selectedSkills}
          toggleFn={toggleSkill}
          placeholder="筛选技能…"
          emptyLabel="没有匹配的技能,试试调整筛选词。"
        />
      </Tabs.Content>
    </Tabs.Root>
  </div>

  <div class="flex justify-end gap-3 pt-1">
    <Button variant="outline" class="rounded-xl" onclick={() => onCancel?.()}>
      取消
    </Button>
    <Button class="rounded-xl" disabled={!hasChanges} onclick={save}>
      保存
    </Button>
  </div>
</div>

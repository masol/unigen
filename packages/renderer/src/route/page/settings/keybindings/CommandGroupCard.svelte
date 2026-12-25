<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import autoAnimate from "@formkit/auto-animate";
    import { IconFolder } from "@tabler/icons-svelte";
    import CommandRow from "./CommandRow.svelte";
    import type { CommandGroup } from "./types";

    let {
        group,
        bindings,
        recordingCommandId,
        onStartRecording,
        onRemoveBinding,
    }: {
        group: CommandGroup;
        bindings: Record<string, string[]>;
        recordingCommandId: string | null;
        onStartRecording: (cmdId: string) => void;
        onRemoveBinding: (cmdId: string, combo: string) => void;
    } = $props();
</script>

<section class="space-y-3 animate-fade-in">
    <div class="flex items-center gap-2 px-1">
        <IconFolder size={16} stroke={1.5} class="text-muted-foreground" />
        <h3
            class="text-xs font-medium text-muted-foreground uppercase tracking-wider"
        >
            {group.category}
        </h3>
        <Badge
            variant="secondary"
            class="rounded-lg text-[10px] h-5 px-1.5 tabular-nums"
        >
            {group.commands.length}
        </Badge>
    </div>

    <div
        class="rounded-xl border border-border/50 divide-y divide-border/30 overflow-hidden"
        use:autoAnimate
    >
        {#each group.commands as command (command.id)}
            <CommandRow
                {command}
                bindings={bindings[command.id] ?? []}
                isRecording={recordingCommandId === command.id}
                {onStartRecording}
                {onRemoveBinding}
            />
        {/each}
    </div>
</section>
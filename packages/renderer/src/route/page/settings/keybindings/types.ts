import type { CommandDescriptor } from "$lib/utils/commands/type";

export type CommandInfo = Omit<CommandDescriptor, "handler">;

export interface CommandGroup {
    category: string;
    commands: CommandInfo[];
}

export interface KeybindingStatsData {
    total: number;
    bound: number;
    unbound: number;
    conflicts: number;
}
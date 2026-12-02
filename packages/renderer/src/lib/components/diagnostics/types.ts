import type { Diagnostic } from "$lib/store/diagnostics.svelte";

export type ViewMode = "time" | "group";
export type DiagnosticsTone = "error" | "warn" | "idle";

export interface GroupBucket {
    key: string;
    items: Diagnostic[];
    errorCount: number;
    warnCount: number;
    lastAt: number;
}
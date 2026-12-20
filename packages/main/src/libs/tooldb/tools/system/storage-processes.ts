// packages/main/src/libs/tooldb/tools/system/storage-processes.ts
import si from "systeminformation";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    topN: z
        .number()
        .int()
        .positive()
        .max(20)
        .default(8)
        .describe("按 CPU 排序返回前 N 个进程，默认 8，上限 20。"),
    includeProcesses: z
        .boolean()
        .default(true)
        .describe("是否包含进程列表。只关心磁盘时可设 false 减小返回。"),
});

const outputSchema = z.object({
    disks: z.array(
        z.object({
            mount: z.string(),
            fs: z.string(),
            sizeGB: z.number(),
            usedGB: z.number(),
            usePercent: z.number(),
            availableGB: z.number(),
        }),
    ),
    processes: z
        .array(
            z.object({
                pid: z.number().int(),
                name: z.string(),
                cpuPercent: z.number(),
                memPercent: z.number(),
            }),
        )
        .optional(),
    hint: z.string().optional(),
});

export const systemStorageProcessesTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "system_storage_processes",
    description:
        "获取磁盘容量使用情况和按 CPU 排序的 Top 进程。" +
        "用于排查“磁盘满了吗”“谁在占 CPU”。实时 CPU 总览用 system_live；" +
        "进程只保留 pid/name/cpu/mem 四字段，完整进程详情不在本工具范围内。" +
        "topN 上限 20，只关心磁盘时设 includeProcesses=false。",
    inputSchema,
    outputSchema,
    execute: async ({ topN, includeProcesses }) => {
        const [fsSize, procs] = await Promise.all([
            si.fsSize(),
            includeProcesses ? si.processes() : Promise.resolve(null),
        ]);

        const disks = fsSize
            .filter((d) => d.size > 0)
            .map((d) => ({
                mount: d.mount,
                fs: d.fs,
                sizeGB: +(d.size / 1024 ** 3).toFixed(1),
                usedGB: +(d.used / 1024 ** 3).toFixed(1),
                usePercent: +d.use.toFixed(1),
                availableGB: +(d.available / 1024 ** 3).toFixed(1),
            }));

        const processes = procs?.list
            ?.slice()
            .sort((a, b) => (b.cpu ?? 0) - (a.cpu ?? 0))
            .slice(0, topN)
            .map((p) => ({
                pid: p.pid,
                name: p.name,
                cpuPercent: +(p.cpu ?? 0).toFixed(1),
                memPercent: +(p.mem ?? 0).toFixed(1),
            }));

        return {
            disks,
            ...(processes ? { processes } : {}),
        };
    },
};
// packages/main/src/libs/tooldb/tools/system/live.ts
import si from "systeminformation";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({
    include: z
        .array(z.enum(["cpu", "memory", "load", "network"]))
        .optional()
        .describe(
            "要采集的维度。默认全部。AI 按需裁剪以降低返回体积时使用，例如只关心 CPU 时传 ['cpu']。",
        ),
});

const outputSchema = z.object({
    cpu: z
        .object({
            currentLoadPercent: z.number(),
            perCore: z.array(z.number()).optional(),
        })
        .optional(),
    memory: z
        .object({
            usedPercent: z.number(),
            availableGB: z.number(),
            swapUsedPercent: z.number().optional(),
        })
        .optional(),
    load: z
        .object({
            avg1: z.number(),
            avg5: z.number(),
            avg15: z.number(),
        })
        .optional(),
    network: z
        .array(
            z.object({
                iface: z.string(),
                rxBytesPerSec: z.number().nullable(),
                txBytesPerSec: z.number().nullable(),
            }),
        )
        .optional(),
    hint: z.string().optional(),
});

export const systemLiveTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "system_live",
    description:
        "获取本机实时负载快照：CPU 使用率、内存/交换使用、load average、网络吞吐。" +
        "用于诊断卡顿、判断资源是否紧张、解释操作缓慢。静态规格用 system_overview；" +
        "磁盘容量和进程列表用 system_storage_processes。" +
        "network 速率首次调用返回 null，第二次起有效。",
    inputSchema,
    outputSchema,
    execute: async ({ include }) => {
        const want = new Set(include ?? ["cpu", "memory", "load", "network"]);
        const tasks: Promise<Partial<z.infer<typeof outputSchema>>>[] = [];

        if (want.has("cpu")) {
            tasks.push(
                si.cpuCurrentLoad().then((l) => ({
                    cpu: {
                        currentLoadPercent: +l.currentLoad.toFixed(1),
                        ...(l.cpus?.length
                            ? { perCore: l.cpus.map((c) => +c.load.toFixed(1)) }
                            : {}),
                    },
                })),
            );
        }
        if (want.has("memory")) {
            tasks.push(
                si.mem().then((m) => ({
                    memory: {
                        usedPercent: +(
                            (m.active / m.total) *
                            100
                        ).toFixed(1),
                        availableGB: +(m.available / 1024 ** 3).toFixed(1),
                        ...(m.swaptotal > 0
                            ? {
                                swapUsedPercent: +(
                                    (m.swapused / m.swaptotal) *
                                    100
                                ).toFixed(1),
                            }
                            : {}),
                    },
                })),
            );
        }
        if (want.has("load")) {
            tasks.push(
                si.currentLoad().then((l) => ({
                    load: {
                        avg1: l.avgLoad,
                        avg5: 0,
                        avg15: 0,
                    },
                })),
            );
        }
        if (want.has("network")) {
            tasks.push(
                si.networkStats().then((s) => ({
                    network: s.map((n) => ({
                        iface: n.iface,
                        rxBytesPerSec: n.rx_sec,
                        txBytesPerSec: n.tx_sec,
                    })),
                })),
            );
        }

        return Object.assign({}, ...(await Promise.all(tasks)));
    },
};
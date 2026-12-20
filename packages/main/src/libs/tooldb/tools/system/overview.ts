// packages/main/src/libs/tooldb/tools/system/overview.ts
import { app } from "electron";
import si from "systeminformation";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({});

const outputSchema = z.object({
    os: z.object({
        platform: z.string(),
        distro: z.string(),
        release: z.string(),
        arch: z.string(),
        hostname: z.string(),
        uefi: z.boolean().optional(),
    }),
    cpu: z.object({
        manufacturer: z.string(),
        brand: z.string(),
        cores: z.number().int(),
        physicalCores: z.number().int(),
        speedGHz: z.number(),
    }),
    memory: z.object({
        totalGB: z.number(),
        availableGB: z.number(),
    }),
    electron: z.object({
        version: z.string(),
        chrome: z.string(),
        node: z.string(),
    }),
    battery: z
        .array(
            z.object({
                percent: z.number().nullable(),
                charging: z.boolean(),
                acConnected: z.boolean(),
            }),
        )
        .optional(),
    hint: z.string().optional(),
});

export const systemOverviewTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "system_overview",
    description:
        "获取本机静态画像：操作系统、CPU 规格、总内存、Electron 运行时版本、电池状态。" +
        "用于判断环境、解释性能差异、确认兼容性。不返回实时使用率；实时负载用 system_live，" +
        "GPU 用 gpu_info。仅首次调用较慢，后续进程内缓存。",
    inputSchema,
    outputSchema,
    execute: async () => {
        const [osInfo, cpu, mem, battery] = await Promise.all([
            si.osInfo(),
            si.cpu(),
            si.mem(),
            si.battery().catch(() => []),
        ]);

        return {
            os: {
                platform: osInfo.platform,
                distro: osInfo.distro,
                release: osInfo.release,
                arch: osInfo.arch,
                hostname: osInfo.hostname,
                uefi: osInfo.uefi ?? undefined,
            },
            cpu: {
                manufacturer: cpu.manufacturer,
                brand: cpu.brand,
                cores: cpu.cores,
                physicalCores: cpu.physicalCores,
                speedGHz: Number(cpu.speed),
            },
            memory: {
                totalGB: +(mem.total / 1024 ** 3).toFixed(1),
                availableGB: +(mem.available / 1024 ** 3).toFixed(1),
            },
            electron: {
                version: app.getVersion(),
                chrome: process.versions.chrome,
                node: process.versions.node,
            },
            ...(battery.length > 0
                ? {
                    battery: battery.map((b) => ({
                        percent: b.percent,
                        charging: b.isCharging,
                        acConnected: b.acConnected,
                    })),
                }
                : { hint: "未检测到电池（台式机或虚拟机）。" }),
        };
    },
};
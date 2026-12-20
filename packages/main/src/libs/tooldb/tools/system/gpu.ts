// packages/main/src/libs/tooldb/tools/system/gpu.ts
import si from "systeminformation";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.object({});

const outputSchema = z.object({
    gpus: z.array(
        z.object({
            vendor: z.string(),
            model: z.string(),
            vramMB: z.number().nullable(),
            temperatureC: z.number().nullable().optional(),
            utilizationPercent: z.number().nullable().optional(),
            external: z.boolean().optional(),
        }),
    ),
    hint: z.string().optional(),
});

export const gpuInfoTool: ToolDefinition<
    z.infer<typeof inputSchema>,
    z.infer<typeof outputSchema>
> = {
    name: "gpu_info",
    description:
        "获取本机 GPU 控制器列表：厂商、型号、显存、温度、利用率、是否外置。" +
        "用于判断是否有独立显卡、显存是否够用、GPU 是否过热或满载。" +
        "system_overview 不含 GPU；实时 CPU/内存用 system_live。" +
        "温度与利用率仅部分平台支持，缺失时为 null 或省略。",
    inputSchema,
    outputSchema,
    execute: async () => {
        const controllers = await si.gpu();

        if (!controllers.length) {
            return {
                gpus: [],
                hint: "未检测到 GPU 控制器（可能为无头环境或驱动未暴露）。",
            };
        }

        return {
            gpus: controllers.map((g) => ({
                vendor: g.vendor ?? "",
                model: g.model ?? "",
                vramMB: g.vram ?? null,
                ...(g.temperatureGpu != null
                    ? { temperatureC: g.temperatureGpu }
                    : {}),
                ...(g.utilizationGpu != null
                    ? { utilizationPercent: g.utilizationGpu }
                    : {}),
                ...(g.external != null ? { external: g.external } : {}),
            })),
        };
    },
};
// packages/main/src/libs/tooldb/tools/memory/kv.ts
//
// 对当前项目 KV store 的读写工具。
// 只做「键值」层面的操作；文件内容走 fs 系列工具。

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { getRunnerContext } from "$libs/project/controllers/tls.js";
import { z } from "zod";
import type { ToolDefinition } from "../../type.js";

const inputSchema = z.discriminatedUnion("op", [
    z.object({
        op: z.literal("get"),
        key: z.string().min(1).describe("要读取的键。"),
    }),
    z.object({
        op: z.literal("set"),
        key: z.string().min(1).describe("要写入的键。"),
        value: z
            .unknown()
            .describe("要写入的值。任意可 JSON 序列化的数据。"),
    }),
    z.object({
        op: z.literal("remove"),
        key: z.string().min(1).describe("要删除的键。"),
    }),
    z.object({
        op: z.literal("list"),
        pattern: z
            .string()
            .min(1)
            .describe("GLOB 模式，例如 glossary:*、cache:*。只返回 key。"),
    }),
]);

export type KvStoreInput = z.infer<typeof inputSchema>;

export interface KvStoreOutput {
    op: string;
    key?: string;
    found?: boolean;
    value?: unknown;
    updatedAt?: string | null;
    removed?: boolean;
    keys?: string[];
}

export const kvStoreTool: ToolDefinition<KvStoreInput, KvStoreOutput> = {
    name: "kv_store",
    description:
        "读写当前项目的键值库（KV store），适合小型、项目级、持久化的结构化数据。\n" +
        "当需要跨工具调用或跨请求保留状态时使用：正在进行的计划、检查点、" +
        "中间结果、工具输出缓存、会话级配置或 feature flag。\n" +
        "不要用于：文件内容（用 read_file / write_file）。\n" +
        "get 返回 { value, found, updatedAt }，判断是否存在看 found。\n" +
        "list 按 GLOB 模式只返回 key。",
    inputSchema,
    execute: async (input) => {
        const ctx = getRunnerContext();
        const db = PrjDB.ensure(ctx.prj);

        switch (input.op) {
            case "get": {
                const row = db.getWithTime<unknown>(input.key);
                return {
                    op: input.op,
                    key: input.key,
                    found: row !== null,
                    value: row?.value ?? null,
                    updatedAt: row?.updatedAt ?? null,
                };
            }
            case "set": {
                db.set(input.key, input.value);
                return { op: input.op, key: input.key };
            }
            case "remove": {
                db.remove(input.key);
                return { op: input.op, key: input.key, removed: true };
            }
            case "list": {
                const keys = db.getByGlob(input.pattern);
                return { op: input.op, keys };
            }
            default: {
                throw new Error(
                    `Unsupported kv_store op: ${(input as { op: string }).op}`,
                );
            }
        }
    },
};
// packages/main/src/api/common/code.cfg.ts
//
// 本机工具 / 代码运行时的静态声明（最小化）。

import {
    CODE_RUNTIME_ENGINE_IDS,
    type CodeRuntimeEngineId,
} from "$types/shared/env/code-runtime.js";
import { z } from "zod";

/**
 * 通用 id 校验器：非空字符串。
 *
 * 外部 JSON 工具允许任意 id，因此不能用内建 enum 做运行时校验。
 */
export const runtimeIdSchema = z.string().min(1);

/** 兼容常量：历史“曾内置”的工具 id（并集，用于排序 / 兼容）。 */
export const RUNTIME_IDS = CODE_RUNTIME_ENGINE_IDS;

/**
 * 兼容常量：内置工具 id。
 *
 * 真实可用 id 由 `applife.codeRuntime.listToolspecs()` 提供；这份是
 * 静态列表，用于 UI 排序与旧版兼容。
 */
export const CODE_RUNTIME_IDS = [
    "python",
    "nodejs",
    "aria2",
    "ffmpeg",
    "bash",
] as const satisfies readonly CodeRuntimeEngineId[];
export type CodeRuntimeId = (typeof CODE_RUNTIME_IDS)[number];

const CODE_RUNTIME_ID_SET = new Set<CodeRuntimeEngineId>(CODE_RUNTIME_IDS);

export function isCodeRuntimeId(id: string): id is CodeRuntimeId {
    return CODE_RUNTIME_ID_SET.has(id as CodeRuntimeEngineId);
}

export type RuntimeKind = "language" | "sandbox" | "utility";

export interface RuntimeInfo {
    /** 工具 id；外部工具允许任意非空字符串。 */
    id: string;
    name: string;
    kind: RuntimeKind;
    tagline: string;
    icon?: string;
    badge?: string;
    approximateDownloadMB?: number;
    testSnippet: string;
    available?: boolean;
}

/**
 * 从 spec 提取 UI 元数据。
 */
export function runtimeInfoFromSpec(spec: {
    id: string;
    name: string;
    kind: RuntimeKind;
    tagline: string;
    icon?: string;
    badge?: string;
    approximateDownloadMB?: number;
    testSnippet: string;
}): RuntimeInfo {
    return {
        id: spec.id,
        name: spec.name,
        kind: spec.kind,
        tagline: spec.tagline,
        icon: spec.icon,
        badge: spec.badge,
        approximateDownloadMB: spec.approximateDownloadMB,
        testSnippet: spec.testSnippet,
        available: true,
    };
}
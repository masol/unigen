// packages/main/src/libs/tooldb/tools/permit-util.ts
//
// 工具执行权限判定。
//
// 权限分四级（严格偏序）：
//   default < config < code < all
//
// - default：只允许写项目目录内（读全部路径不受限）。
// - config ：在上一级基础上，允许 AI 修改 unigen 配置（reload_agent / install_agent）。
// - code   ：在上一级基础上，允许 AI 创建或执行代码（exec / run_agent / create_code_cap）。
// - all    ：放行全部要求，包括读写项目目录外的任意路径。
//
// 状态持久化在项目 DB 的 ProjectDbKeys.approval 下；非四个枚举值一律按 default 处理。
// 升级是持久化的：用户一旦确认升级，该项目将保持在所选级别，直到被手动降级。

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { getRunnerContext } from "$libs/project/controllers/runner.js";
import type { IProjectContext } from "$libs/project/type.js";
import { ProjectDbKeys } from "$libs/utils/db/dbkeys.js";
import { user_confirm } from "$libs/utils/ui/confirm.js";
import Logger from "electron-log/main.js";
import { resolveReadPath, toProjectRelative } from "./path-utils.js";

export type PermissionLevel = "default" | "config" | "code" | "all";

const LEVELS = ["default", "config", "code", "all"] as const;
const RANK: Record<PermissionLevel, number> = {
    default: 0,
    config: 1,
    code: 2,
    all: 3,
};

const LABEL: Record<PermissionLevel, string> = {
    default: "默认权限",
    config: "配置权限",
    code: "代码权限",
    all: "全部权限",
};

function normalizeLevel(raw: unknown): PermissionLevel {
    return typeof raw === "string" &&
        (LEVELS as readonly string[]).includes(raw)
        ? (raw as PermissionLevel)
        : "default";
}

/** 读取当前项目的权限级别。任何非枚举值 / 缺失一律视为 default。 */
export function getCurrentLevel(prj: IProjectContext): PermissionLevel {
    const db = PrjDB.ensure(prj);
    return normalizeLevel(db.get<string>(ProjectDbKeys.approval));
}

/** 判定当前项目是否已经拥有至少 required 级别的权限。 */
export function hasPermission(
    required: PermissionLevel,
    prj: IProjectContext = getRunnerContext().prj,
): boolean {
    return RANK[getCurrentLevel(prj)] >= RANK[required];
}

/** 直接写入权限级别；仅供本模块和显式降级路径使用。 */
export function setLevel(prj: IProjectContext, level: PermissionLevel): void {
    PrjDB.ensure(prj).set(ProjectDbKeys.approval, level);
}

export interface RequirePermissionOptions {
    /** 覆盖默认标题。 */
    title?: string;
    /** 附加在确认正文末尾的补充说明。 */
    extraDetail?: string;
    /** 是否按“危险操作”样式展示确认框；默认 `required === "all"` 时为 true。 */
    destructive?: boolean;
}

/**
 * 请求至少 required 级别的权限；已满足则直接返回 true，不弹窗。
 *
 * - required === "default" 恒为 true，不校验也不弹窗（等同于「无额外要求」）。
 * - 用户显式确认：把项目权限永久提升到 required，并返回 true。
 * - 用户取消 / 关闭 / 超时 / 异常：返回 false，不修改现状。
 */
export async function requirePermission(
    required: PermissionLevel,
    reason: string,
    opts: RequirePermissionOptions = {},
): Promise<boolean> {
    if (required === "default") return true;

    const ctx = getRunnerContext();
    const current = getCurrentLevel(ctx.prj);
    if (RANK[current] >= RANK[required]) return true;

    const trimmedReason = reason.trim() || "(未提供说明)";
    const message =
        `AI 正在尝试执行需要「${LABEL[required]}」的操作：\n` +
        `${trimmedReason}\n\n` +
        `当前：「${LABEL[current]}」\n`;

    Logger.info(
        `[permit] 请求权限升级: ${current} → ${required}；原因: ${trimmedReason}`,
    );

    const approved = await user_confirm(ctx.prj, {
        title: opts.title ?? `需要「${LABEL[required]}」`,
        message,
        confirmLabel: `授予「${LABEL[required]}」`,
        cancelLabel: "取消",
        destructive: opts.destructive ?? required === "all",
    });

    if (!approved) {
        Logger.info(`[permit] 用户拒绝升级到 ${required}`);
        return false;
    }

    setLevel(ctx.prj, required);
    Logger.info(`[permit] 用户授予权限: ${current} → ${required}`);
    return true;
}

/**
 * 解析写路径：
 * - 项目内：直接返回，不请求任何权限；
 * - 项目外：先请求 `all` 权限，未获批则抛错（不静默改写路径）。
 *
 * 与 `resolveProjectWritePath` 的“非法输入 / 项目根”判定保持一致：
 * - 空 path 直接抛错；
 * - `allowRoot=false` 时禁止以项目根为目标。
 */
export async function resolveWritePathWithPermission(
    rawPath: string,
    options: { allowRoot?: boolean } = {},
): Promise<string> {
    const abs = resolveReadPath(rawPath);
    const rel = toProjectRelative(abs);

    if (rel !== null) {
        if (!options.allowRoot && rel === ".") {
            throw new Error("路径不能是项目根目录本身。");
        }
        return abs;
    }

    const approved = await requirePermission(
        "all",
        `写入项目目录外的路径: ${abs}`,
        {
            title: "需要「全部权限」",
            destructive: true,
        },
    );
    if (!approved) {
        throw new Error(
            `路径超出项目目录，且未获得「全部权限」，已拒绝: ${rawPath}。`,
        );
    }

    return abs;
}
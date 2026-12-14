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
// 状态持久化在项目 DB 的 ProjectDbKeys.approval 下，表示项目级默认权限；
// 非四个枚举值一律按 default 处理。
//
// requirePermission 的确认只对本次操作临时生效，不会修改项目级默认权限。
// 若用户希望项目内长期使用某个级别，需要在对话输入框右侧、发送按钮左侧
// 手动切换项目级默认权限。

import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { getRunnerContext, getRunnerContextWithNull } from "$libs/project/controllers/tls.js";
import type { IProjectContext } from "$libs/project/type.js";
import { getCurrentProject } from "$libs/utils/api/index.js";
import { ProjectDbKeys } from "$libs/utils/db/dbkeys.js";
import { throwUnprocessable } from "$libs/utils/err.js";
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

const LEVEL_EFFECT: Record<PermissionLevel, string> = {
    default: "仅允许写入项目目录内；读取路径不受限。",
    config: "在默认权限基础上，允许 AI 修改 unigen 配置。",
    code: "在配置权限基础上，允许 AI 创建或执行代码。",
    all: "在代码权限基础上，允许读写项目目录外的任意路径。",
};

const RISK_NOTICE: Partial<Record<PermissionLevel, string>> = {
    code: "「代码权限」允许 AI 创建或执行代码。请确认你理解并信任本次操作及其来源。",
    all: "「全部权限」允许更改项目目录外的任意路径。请仅在你确认该操作可信时临时授予。",
};

function formatMarkdownLiteral(text: string): string {
    const maxTicks = Math.max(
        0,
        ...(text.match(/`+/g) ?? []).map((run) => run.length),
    );
    const fence = "`".repeat(Math.max(3, maxTicks + 1));
    return `${fence}text\n${text}\n${fence}`;
}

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

/**
 * 直接写入项目级默认权限级别。
 * 仅供用户手动切换项目级默认权限和显式降级路径使用；
 * requirePermission 的临时授权不得调用本函数。
 */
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
 * 请求本次操作至少 required 级别的临时权限；已满足则直接返回 true，不弹窗。
 *
 * - required === "default" 恒为 true，不校验也不弹窗（等同于「无额外要求」）。
 * - 用户显式确认：仅本次操作临时放行到 required，并返回 true；
 *   不修改项目级默认权限。
 * - 用户取消 / 关闭 / 超时：返回 false，不修改现状。
 *
 * 若希望项目内长期生效，用户需在对话输入框右侧、发送按钮左侧
 * 手动切换项目级默认权限。
 */

export async function requirePermission(
    required: PermissionLevel,
    reason: string,
    opts: RequirePermissionOptions = {},
): Promise<boolean> {
    if (required === "default") return true;

    const prj = getCurrentProject();
    const ctx = getRunnerContextWithNull();
    const currentPrj = ctx?.prj || prj;
    if (!currentPrj) {
        throwUnprocessable("无法获取当前项目对象.")
    }
    const current = getCurrentLevel(currentPrj);
    if (RANK[current] >= RANK[required]) return true;

    const trimmedReason = reason.trim() || "(未提供说明)";
    const riskNotice = RISK_NOTICE[required];

    // 第一焦点：用户需要判断的操作原因。
    // 权限变更、允许范围、风险、长期生效方式都退到后面，避免重复说明抢占焦点。
    const message = [
        "**操作原因**",
        "",
        formatMarkdownLiteral(trimmedReason),
        "",
        `**权限**：项目默认「${LABEL[current]}」→ 本次临时「${LABEL[required]}」`,
        "",
        `**本次允许**：${LEVEL_EFFECT[required]}`,
        ...(riskNotice ? ["", `**风险**：${riskNotice}`] : []),
        "",
        "---",
        "",
        "仅本次操作有效，项目默认权限不变；取消则本次操作不会继续。",
        `如需长期允许「${LABEL[required]}」，请在对话输入框右侧、发送按钮左侧手动切换项目默认权限。`,
    ].join("\n");

    Logger.info(
        `[permit] 请求临时权限: ${current} → ${required}；原因: ${trimmedReason}`,
    );

    const approved = await user_confirm(currentPrj, {
        title: opts.title ?? `本次操作需要「${LABEL[required]}」`,
        message,
        markdown: true,
        confirmLabel: `临时授予「${LABEL[required]}」并继续`,
        cancelLabel: "取消本次操作",
        destructive: opts.destructive ?? required === "all",
    });

    if (!approved) {
        Logger.info(`[permit] 用户拒绝临时授予 ${required}`);
        return false;
    }

    // 注意：这里不得调用 setLevel。
    // 本次确认只对当前操作临时生效，不能修改项目级默认权限。
    Logger.info(`[permit] 用户临时授予权限: ${current} → ${required}`);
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
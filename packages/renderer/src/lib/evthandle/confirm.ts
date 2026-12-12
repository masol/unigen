import { confirmStore } from "$lib/store/ui/confirm.svelte";
import type { DialogSize } from "$lib/store/ui/dialog.svelte";
import { safeApi } from "$lib/utils/api";

type ConfirmVariant = "question" | "success" | "info" | "error" | "warning";

type ConfirmRequest = {
    title: string;
    message: string;
    icon?: string;
    markdown?: boolean;
    size?: DialogSize;
    hideCancel?: boolean;
    variant?: ConfirmVariant;
    confirmLabel?: string;
    cancelLabel?: string;
    destructive?: boolean;
};

export type ConfirmClarifyEvent = {
    question: string;
    uuid: string;
    options?: string[];
};

const CONFIRM_VARIANTS = new Set<ConfirmVariant>([
    "question",
    "success",
    "info",
    "error",
    "warning",
]);

const CONFIRM_ANSWER_YES = "yes";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function isConfirmVariant(value: unknown): value is ConfirmVariant {
    return (
        typeof value === "string" &&
        CONFIRM_VARIANTS.has(value as ConfirmVariant)
    );
}

function asOptionalString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
    return typeof value === "boolean" ? value : undefined;
}

function decodeConfirmRequest(
    question: string,
    options?: string[],
): ConfirmRequest {
    const raw = options?.[0];
    const legacyTitle = raw?.trim();
    const legacyConfirmLabel = options?.[1]?.trim();

    const legacyFallback: ConfirmRequest = {
        title: legacyTitle || "请确认",
        message: question,
        confirmLabel: legacyConfirmLabel || "确定",
        variant: "question",
    };

    if (!raw) {
        return legacyFallback;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        // 兼容旧协议：options[0] 是 title，options[1] 是 confirmLabel。
        return legacyFallback;
    }

    const candidate =
        isRecord(parsed) &&
            parsed.type === "user_confirm" &&
            parsed.version === 1 &&
            isRecord(parsed.request)
            ? parsed.request
            : parsed;

    if (!isRecord(candidate)) {
        return legacyFallback;
    }

    const title = asOptionalString(candidate.title)?.trim() || "请确认";
    const message = asOptionalString(candidate.message) ?? question;
    const sizeValue = asOptionalString(candidate.size)?.trim();
    const variant = isConfirmVariant(candidate.variant)
        ? candidate.variant
        : "question";

    return {
        title,
        message,
        icon: asOptionalString(candidate.icon),
        markdown: asOptionalBoolean(candidate.markdown),
        size: sizeValue ? (sizeValue as DialogSize) : "xl6",
        hideCancel: asOptionalBoolean(candidate.hideCancel),
        variant,
        confirmLabel: asOptionalString(candidate.confirmLabel)?.trim() || "确定",
        cancelLabel: asOptionalString(candidate.cancelLabel)?.trim() || undefined,
        destructive: asOptionalBoolean(candidate.destructive),
    };
}

/**
 * 处理 clarify 通道上的 confirm 模式。
 * 由 clarify.ts 的单一 listener 分发调用，不自行注册 evtbus。
 */
export async function handleConfirmClarify(
    evt: ConfirmClarifyEvent,
): Promise<void> {
    const request = decodeConfirmRequest(evt.question, evt.options);

    safeApi().project.notify_user({
        msg: `有信息需要您确认。`,
        // current: sid === sessionStore.activeSessionId,
        duration: 15000,
    }).catch(console.log)

    const answer = await confirmStore.request(request);

    await safeApi().project.clarify({
        uuid: evt.uuid,
        answer: answer ? CONFIRM_ANSWER_YES : "",
    });
}
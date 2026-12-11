// packages/main/src/libs/utils/requirement/embedding.ts

import { getGlobalEmbeddingService } from "$libs/searchsrv/global-embedding-service.js";
import { evtbus } from "$libs/utils/evtbus.js";
import Logger from "electron-log/main.js";
import { listSimpleCandidates } from "./candidates.js";
import { REQUIRED_PERMISSION, SIMPLE_SPECS } from "./constants.js";
import { ensureWritePermission } from "./permission.js";
import { applySimpleCandidate, checkSimple } from "./simple.js";
import { readSimpleModel, snapshotConfig } from "./snapshot.js";
import type {
    CheckResult,
    EnsureOptions,
    EnsureResult,
    SimpleCandidate,
} from "./types.js";
import { validateEmbeddingCandidate } from "./validate.js";

const spec = SIMPLE_SPECS.embedding;

/**
 * 等待嵌入索引时的单次超时。
 *
 * 超时不是放弃，只是从等待中醒来重新观察 `switching`：
 *   - 已不在重建：容错返回；
 *   - 仍在重建：继续下一轮等待。
 */
const EMBEDDING_READY_TIMEOUT_MS = 2_000;

let ensureEmbeddingInFlight: Promise<EnsureResult> | null = null;

/** 检查嵌入模型是否已配置且可用。 */
export function checkEmbedding(): CheckResult {
    return checkSimple(spec);
}

/**
 * 自动配置/启用嵌入模型；写入后等待向量索引重建完成。
 *
 * 并发调用会合并到同一个 in-flight Promise：首个调用负责 check / 测活 /
 * 请求权限 / 写配置 / 等索引，其余调用只等待结果，避免同时弹出多个权限对话框。
 */
export function ensureEmbedding(
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    if (ensureEmbeddingInFlight) return ensureEmbeddingInFlight;

    const task: Promise<EnsureResult> = ensureEmbeddingInternal(opts).finally(() => {
        if (ensureEmbeddingInFlight === task) {
            ensureEmbeddingInFlight = null;
        }
    });

    ensureEmbeddingInFlight = task;
    return task;
}

async function ensureEmbeddingInternal(
    opts: EnsureOptions = {},
): Promise<EnsureResult> {
    const first = checkSimple(spec);

    if (first.ok) {
        const configValue = readSimpleModel(snapshotConfig(), spec.action);
        await waitForEmbeddingIndex(configValue);
        return { ok: true };
    }

    const snap = snapshotConfig();
    const preferred = readSimpleModel(snap, spec.action);
    const candidates = listSimpleCandidates(spec, snap, preferred);

    let candidate: SimpleCandidate | null = null;
    for (const item of candidates) {
        if (await validateEmbeddingCandidate(item)) {
            candidate = item;
            break;
        }
    }

    if (!candidate) {
        Logger.info(
            "[requirement/ensure] 找不到通过有效性测试的嵌入模型候选，留待后续处理。",
        );
        return { ok: false, reason: "no-candidate", check: first };
    }

    const reason = candidate.enableProviderId
        ? `自动补齐${spec.label}「${candidate.modelId}」并启用其服务商。`
        : `自动配置${spec.label}为「${candidate.modelId}」。`;
    const allowed = await ensureWritePermission(
        opts.permission ?? REQUIRED_PERMISSION,
        reason,
    );
    if (!allowed) {
        Logger.info(`[requirement/ensure] 用户拒绝${spec.label}的自动补齐。`);
        return { ok: false, reason: "denied", check: first };
    }

    applySimpleCandidate(spec, candidate);

    const after = checkSimple(spec);
    if (!after.ok) {
        return {
            ok: false,
            reason: "error",
            check: after,
            errorMessage: "写入配置后检查仍未通过（可能存在并发修改）。",
        };
    }

    await waitForEmbeddingIndex(candidate.configValue);
    return { ok: true };
}

/**
 * 等待嵌入索引重建结束。
 *
 * 超时只用于“从等待中醒来重新观察状态”，不是放弃：
 *   - 超时后若 `switching` 已为 false，按容错处理直接返回；
 *   - 若仍在重建，继续下一轮等待。
 */
async function waitForEmbeddingIndex(model: string): Promise<void> {
    const service = getGlobalEmbeddingService();

    while (service.switching) {
        const ready = await waitForEmbeddingReady(
            model,
            EMBEDDING_READY_TIMEOUT_MS,
        );
        if (ready) return;

        if (!service.switching) {
            Logger.debug(
                "[requirement/ensure] 等待嵌入索引超时，但当前已不在重建，按就绪处理。",
            );
            return;
        }

        Logger.debug("[requirement/ensure] 嵌入索引仍在重建，继续等待。");
    }
}

function waitForEmbeddingReady(
    model: string,
    timeoutMs: number,
): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        function finish(value: boolean): void {
            if (settled) return;
            settled = true;

            if (timer) clearTimeout(timer);
            evtbus.off("embedding:ready", onReady);
            resolve(value);
        }

        function onReady(payload: { model: string }): void {
            if (payload.model !== model) return;
            finish(true);
        }

        timer = setTimeout(() => finish(false), timeoutMs);
        evtbus.on("embedding:ready", onReady);

        // 极小概率：事件在注册监听前已经发出，但当前状态已从重建中退出。
        // 主动补一次状态检查，避免无谓地等满一个超时窗口。
        if (!getGlobalEmbeddingService().switching) {
            finish(true);
        }
    });
}
// packages/main/src/libs/search/skill/aggregate.ts
import Logger from 'electron-log/main.js';
import pTimeout from 'p-timeout';
import { toHandle } from './download-handle.js';
import { SkillApiError } from './errors.js';
import type { SkillSearchProvider } from './providers/provider.js';
import type {
    SearchSkillsOptions,
    SkillSearchRawHit,
    SkillSearchResultItem,
} from './types.js';

/**
 * 多源聚合。
 *
 * 语义（本文件的核心契约，改动前请先想清楚）：
 *
 * 1. **"有结果就正常返回"**：任一 provider 在其 timeout 内返回东西（哪怕 0 条），
 *    聚合结果就算"成功"（外层就**不会**带 `error`）。只有**所有** provider 都
 *    失败/超时，才向上抛"全部失败"。
 * 2. **两级超时，只对外暴露一个数字**：
 *    - 单 provider：`perProviderTimeoutMs`（默认 20s，所有 provider 统一）；
 *    - 聚合兜底：`aggregateTimeoutMs`（未显式配置时默认
 *      `max(6s, max(每源超时) + 1s)`，保证不会早于任何单源超时触发）。
 *    正常情况下单 provider 超时即可让该路 settle；聚合兜底是防御性的。
 * 3. **静默降级**：失败源不出现在结果里，也不出现在 `counts` 里（`counts` 只记录
 *    "成功返回"的源）；上层不暴露"哪个源挂了"。**但日志会保留原因**——
 *    单源失败在 `runOne` 里 `Logger.warn`，聚合兜底超时在 fallback 里
 *    `Logger.warn`，避免出问题时只能看到"全部不可用"。
 * 4. **每个源都少取**：`perSourceLimit` 默认为 `ceil(limit / providerCount)`，
 *    避免任一源挤占聚合名额；聚合层 rerank 后再按 `limit` 截断。
 * 5. **rerank 只在本层做**：provider 只返回原始 hit，排序由这里统一决定，
 *    保证跨源可比。这是保守的启发式排序，不引入外部 rerank 依赖。
 * 6. **downloadHandle 只在本层生成**：`toHandle(\`${source}:${id}\`)`，
 *    保证跨源一致、与 provider 实现解耦（避免类似 Meyo 漏加导致 type error）。
 *
 * 返回值：
 * - `items`：已 rerank + 截断；
 * - `counts`：**成功**源的命中数（失败源不出现）；
 * - `requestId`：若恰好只有一个成功源且它提供了 requestId，则透传；
 *   否则空串（多源 requestId 语义不明确，宁可不给）。
 *
 * 抛错：
 * - 参数非法 → `SkillApiError('invalid-input')`，上层原样上抛；
 * - 全部 provider 失败/超时 → 抛 `SkillApiError('service')` 并附 `__aggregateError`，
 *   由上层统一转成结构化 error。
 *
 * 超时语义（**重要**）：
 * - `runOne` 不依赖 `pTimeout.fallback`——超时走 `AbortController` 主动中断该
 *   provider 的底层请求，然后由 catch 把该源标记 `ok: false`；
 * - 主动 abort 的原因：`pTimeout` 只会 reject promise，不会通知 fetch 取消。
 *   不 abort 的话，被 pTimeout 淘汰的 Meyo 请求会在后台继续跑满它的内部
 *   超时（`api-client` 兜底 60s），持续占用 socket 与带宽，长期拖垮宿主机；
 * - "全部超时"会正确抛"所有搜索源均不可用"，与顶部设计一致；
 * - "部分超时 / 部分成功"仍按静默降级处理（成功的源照常返回）；
 * - 若提供 `fallback`，超时会伪造成"成功返回 0 条"，掩盖"服务全挂"的状态。
 */
export type AggregateOptions = SearchSkillsOptions;

interface ProviderOutcome {
    providerId: string;
    hits: SkillSearchRawHit[];
    ok: boolean;
    requestId: string;
}

export interface AggregateSearchOutput {
    items: SkillSearchResultItem[];
    requestId: string;
    /** 只包含**成功返回**的源。 */
    counts: Record<string, number>;
}

/**
 * 默认单源超时（毫秒）。**所有 provider 统一**，不再按 id 分档。
 *
 * 为什么是 20s：
 * - Meyo（DeepSkill Market）的 `/skills/search/deep` 是服务端深度语义搜索，
 *   官方 Python 脚本对同一接口设置 `timeout=60`（deep_skill_search.py），
 *   实测正常返回通常在 5~15s 之间浮动，20s 能容纳网络抖动与服务端负载波动；
 * - SkillHub / ClawHub / ModelScope 是普通关键字检索，正常 100~500ms 返回；
 *   20s 只是"上界"，`pTimeout` 不会为了等满 20s 而阻塞，会以实际 settle 时间为准；
 * - 统一预算避免了"按源分档"带来的配置复杂度，也避免了"没有实测数据支撑的
 *   经验值时"的调参陷阱（历史上 4s 一刀切让 Meyo 全量超时即为例证）。
 *
 * 如某个环境确需差异（离线 / 弱网 / 压测），可用 `perProviderTimeoutMs`
 * 或 `perProviderTimeouts[providerId]` 显式 override——但这是 opt-in 能力，
 * 不属于默认行为。
 */
const DEFAULT_PER_PROVIDER_TIMEOUT_MS = 20_000;

/**
 * 聚合兜底预算（毫秒，**下限锚点**）。
 *
 * 实际生效值 = `max(DEFAULT_AGGREGATE_TIMEOUT_MS, maxProviderTimeoutMs + buffer)`：
 * - 默认情况下 `max(6000, 20000 + 1000) = 21000`，保证聚合层不会早于任何
 *   provider 超时触发（否则会把本可以正常返回的 provider 也判死）；
 * - 用户把 `perProviderTimeoutMs` 压到极短（例如 500ms）时，这条下限能
 *   保证聚合层至少等到 6s，给正常 source 足够的 settle 空间。
 */
const DEFAULT_AGGREGATE_TIMEOUT_MS = 6_000;
const AGGREGATE_TIMEOUT_BUFFER_MS = 1_000;
const MIN_TIMEOUT_MS = 200;
const MAX_TIMEOUT_MS = 60_000;

export async function aggregateSearch(
    providers: readonly SkillSearchProvider[],
    query: string,
    options: AggregateOptions,
    signal: AbortSignal,
): Promise<AggregateSearchOutput> {
    if (providers.length === 0) {
        throw new SkillApiError('invalid-input', 0, 'no search providers registered');
    }
    if (signal.aborted) {
        // 取消不是"失败"：返回空结果让上层根据 signal 状态自行决定要不要
        // 转成 search_timeout。
        return { items: [], requestId: '', counts: {} };
    }

    const trimmed = query.trim();
    if (!trimmed) {
        throw new SkillApiError('invalid-input', 0, 'search query must not be empty');
    }

    const limit = clampInt(options.limit ?? 8, 1, 50);
    const perSourceLimit =
        options.perSourceLimit ?? Math.max(1, Math.ceil(limit / providers.length));

    // 每个 provider 的超时解析：显式 override（逐源） > 显式 override（全局）
    // > 默认 20s（统一）。不做按 provider id 的默认分档。
    const resolveProviderTimeoutMs = (providerId: string): number => {
        const configured =
            options.perProviderTimeouts?.[providerId]
            ?? options.perProviderTimeoutMs
            ?? DEFAULT_PER_PROVIDER_TIMEOUT_MS;
        return clampInt(configured, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    };

    const maxProviderTimeoutMs = Math.max(
        ...providers.map((p) => resolveProviderTimeoutMs(p.id)),
    );

    // 聚合兜底必须 >= 最慢 provider 的超时，否则会提前触发
    // （`Promise.allSettled(tasks)` 还没 settle 就被 pTimeout 抢跑，会把
    // 本可以正常返回的 provider 也判死）。
    const aggregateTimeoutMs = Math.max(
        maxProviderTimeoutMs,
        clampInt(
            options.aggregateTimeoutMs
            ?? Math.max(
                DEFAULT_AGGREGATE_TIMEOUT_MS,
                maxProviderTimeoutMs + AGGREGATE_TIMEOUT_BUFFER_MS,
            ),
            maxProviderTimeoutMs,
            MAX_TIMEOUT_MS,
        ),
    );

    const providerOptions: SearchSkillsOptions = {
        ...options,
        limit,
        perSourceLimit,
    };

    const tasks = providers.map((provider) =>
        runOne(
            provider,
            trimmed,
            providerOptions,
            resolveProviderTimeoutMs(provider.id),
            signal,
        ),
    );

    // 聚合兜底：防御"用户把 perProviderTimeoutMs 配得比 aggregateTimeoutMs 还大"
    // 的极端情况。`runOne` 自身已经用 p-timeout 保证 settle，因此这里的
    // fallback 不会误伤正常结果；超时兜底时退回"全 failed"，由下方统一抛错。
    const settled: PromiseSettledResult<ProviderOutcome>[] = await pTimeout(
        Promise.allSettled(tasks),
        {
            milliseconds: aggregateTimeoutMs,
            message: `aggregate search timed out after ${aggregateTimeoutMs}ms`,
            fallback: () => {
                Logger.warn(
                    `[Skill.Search] aggregate 兜底超时 ${aggregateTimeoutMs}ms，` +
                    `全部 ${providers.length} 个 provider 被强制标记为失败 ` +
                    `(providers=${providers.map((p) => p.id).join(',')})`,
                );
                return providers.map(
                    (p): PromiseSettledResult<ProviderOutcome> => ({
                        status: 'rejected',
                        reason: new Error(`provider "${p.id}" aggregate-timeout`),
                    }),
                );
            },
        },
    ).catch((error) => {
        // fallback 不会抛错，这里是理论上的防御路径；保留日志以便排查
        // p-timeout 自身或 provider 任务发生意外时能看到根因。
        Logger.warn(
            `[Skill.Search] aggregate pTimeout 抛出异常，按全部失败处理: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)
            }`,
        );
        return providers.map(
            (p): PromiseSettledResult<ProviderOutcome> => ({
                status: 'rejected',
                reason: new Error(`provider "${p.id}" aggregate-timeout`),
            }),
        );
    });

    const outcomes: ProviderOutcome[] = [];
    for (const s of settled) {
        if (s.status === 'fulfilled') outcomes.push(s.value);
    }
    const okOutcomes = outcomes.filter((o) => o.ok);

    if (okOutcomes.length === 0) {
        // 单源失败已在 runOne 里各自 warn；这里不再重复逐源明细，
        // 交给上层（SkillHub.search 的 catch）统一打 error 带 query 上下文。
        const error = new SkillApiError('service', 0, '所有搜索源均不可用');
        // 携带 __aggregateError，让上层转成结构化 error 时不需要重新推断原因。
        (error as SkillApiError & { __aggregateError?: true }).__aggregateError = true;
        throw error;
    }

    const items = dedupeAndRank(okOutcomes, trimmed, limit);

    const counts: Record<string, number> = {};
    for (const o of okOutcomes) counts[o.providerId] = o.hits.length;

    // 只有单源成功才透传 requestId；多源时 requestId 语义复杂（哪个源的？），
    // 宁可不给。
    const requestId =
        okOutcomes.length === 1 && okOutcomes[0]!.requestId ? okOutcomes[0]!.requestId : '';

    return { items, requestId, counts };
}

async function runOne(
    provider: SkillSearchProvider,
    query: string,
    options: SearchSkillsOptions,
    timeoutMs: number,
    signal: AbortSignal,
): Promise<ProviderOutcome> {
    const startedAt = Date.now();
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => controller.abort();

    if (signal.aborted) {
        controller.abort();
    } else {
        signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
        timedOut = true;
        // 主动中止该 provider 的底层请求：pTimeout 只会 reject，不会通知
        // fetch 取消。不 abort 的话，Meyo 这类内部 fetch 超时更长的源会继续
        // 在后台跑满，白白占用 socket 与带宽。
        controller.abort();
    }, timeoutMs);

    try {
        // 不提供 fallback：p-timeout 在超时 reject，让 catch 统一把该源
        // 视为不可用（ok=false）。这保证"所有源都超时"能被识别为全失败，
        // 而不是伪装成"成功返回 0 条"。部分源超时、部分源成功时仍按
        // 静默降级处理。
        const raw = await pTimeout(provider.search(query, options, controller.signal), {
            milliseconds: timeoutMs,
            message: `provider "${provider.id}" search timed out after ${timeoutMs}ms`,
        });

        const hits = raw?.items ?? [];
        // debug 级：成功路径默认不输出，方便打开 debug 时量延迟 / 命中数。
        Logger.debug(
            `[Skill.Search] provider "${provider.id}" ok in ${Date.now() - startedAt}ms ` +
            `(${hits.length} hits)`,
        );

        return {
            providerId: provider.id,
            hits,
            ok: true,
            requestId: raw?.requestId ?? '',
        };
    } catch (error) {
        const durationMs = Date.now() - startedAt;

        // 用户主动取消：不算错误。上层会按 signal 状态自行转成 search_timeout，
        // 这里只记 debug，避免每次取消都刷 warn/error。
        if (signal.aborted) {
            Logger.debug(
                `[Skill.Search] provider "${provider.id}" aborted by runner signal ` +
                `after ${durationMs}ms`,
            );
            return { providerId: provider.id, hits: [], ok: false, requestId: '' };
        }

        const info = describeError(error);
        // 超时路径：可能是本地 setTimeout 触发 / pTimeout 触发 / 聚合层 abort
        // 通过 AbortController 传导到 provider 内部（`AbortError` 的 name 不是
        // "timeout"），也可能是 provider 内部 `options.timeoutMs` 更短的显式
        // 超时。统一按 timeout 语义记 warn，便于排障。
        if (timedOut || info.type === 'timeout') {
            Logger.warn(
                `[Skill.Search] provider "${provider.id}" 超时 after ${durationMs}ms ` +
                `(budget=${timeoutMs}ms, type=${info.type}): ${info.message}`,
            );
            return { providerId: provider.id, hits: [], ok: false, requestId: '' };
        }

        // 其它失败（network / http / service / invalid-response ...）仍视为降级，
        // 但保留原因日志，避免"全部不可用"时只能看到聚合层汇总。
        Logger.warn(
            `[Skill.Search] provider "${provider.id}" 失败 after ${durationMs}ms ` +
            `(type=${info.type}): ${info.message}`,
        );

        return { providerId: provider.id, hits: [], ok: false, requestId: '' };
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onExternalAbort);
    }
}

function clampInt(n: number, min: number, max: number): number {
    if (!Number.isFinite(n)) return min;
    return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * 把 runOne 内捕获的错误转成可读的 `{ type, message }` 供日志使用。
 *
 * - `SkillApiError` 保留 `kind`（timeout/network/http/service/...）；
 * - `pTimeout` 抛出的 `TimeoutError` 归为 `timeout`；
 *   兜底再用 `message.includes('timed out')` 判一次，兼容不同 p-timeout 版本；
 * - 其它 Error 用 `name`（如 `AbortError` / `TypeError`）作为 type。
 */
function describeError(error: unknown): { type: string; message: string } {
    if (error instanceof SkillApiError) {
        return { type: error.kind, message: error.message };
    }
    if (error instanceof Error) {
        if (error.name === 'TimeoutError' || error.message.includes('timed out')) {
            return { type: 'timeout', message: error.message };
        }
        return { type: error.name || 'Error', message: error.message };
    }
    return { type: typeof error, message: String(error) };
}

/**
 * 跨源 rerank。
 *
 * 打分（越大越好）：
 *   - name 精确匹配 query（大小写不敏感）：+100
 *   - name 包含 query：+40
 *   - description 包含 query：+20
 *   - 源本身给了 `reason`（Meyo）：+10
 *   - 版本号 major>=1：+2
 *   - 下载量：`log10(1 + downloads) * 5` 的软加权
 *
 * 排序：分数降序 → 下载量降序 → id 字典序。
 *
 * 说明：这是**保守**的启发式——跨源字段差异大，宁可不重排也不误伤。
 * 上层若要做真正的语义 rerank，可以在拿到 items 后再过一次。
 *
 * 补充：本层同时负责生成 `downloadHandle`（`toHandle(\`${source}:${id}\`)`），
 * provider 侧无需、也**不应**关心句柄格式；这保证无论接入多少源，
 * 会话 auth map 的 handle 语义都是稳定的。
 *
 * `skillMdUrl` / `installCommand` 只做透传，不参与排序——它们描述的是
 * 下载/安装回退路径，与"相关性"正交。
 */
function dedupeAndRank(
    outcomes: readonly ProviderOutcome[],
    query: string,
    limit: number,
): SkillSearchResultItem[] {
    const seen = new Set<string>();
    const q = query.toLowerCase();

    interface Scored {
        item: SkillSearchResultItem;
        score: number;
        downloads: number;
    }

    const scored: Scored[] = [];
    for (const outcome of outcomes) {
        for (const hit of outcome.hits) {
            const key = `${hit.source}::${hit.id}`;
            if (seen.has(key)) continue;
            seen.add(key);

            const nameLower = hit.name.toLowerCase();
            const descLower = (hit.description ?? '').toLowerCase();

            let score = 0;
            if (nameLower === q) score += 100;
            else if (nameLower.includes(q)) score += 40;
            if (descLower.includes(q)) score += 20;
            if (hit.reason) score += 10;
            if (hit.version && /^[1-9]/.test(hit.version)) score += 2;

            const downloads = Math.max(0, hit.downloadCount || 0);
            score += Math.log10(1 + downloads) * 5;

            scored.push({
                item: {
                    id: hit.id,
                    source: hit.source,
                    name: hit.name,
                    description: hit.description,
                    downloadCount: downloads,
                    reason: hit.reason,
                    zipUrl: hit.zipUrl,
                    downloadHandle: toHandle(`${hit.source}:${hit.id}`),
                    skillMdUrl: hit.skillMdUrl,
                    installCommand: hit.installCommand,
                    homepage: hit.homepage,
                    version: hit.version,
                    ownerHandle: hit.ownerHandle,
                    tags: hit.tags,
                },
                score,
                downloads,
            });
        }
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.downloads !== a.downloads) return b.downloads - a.downloads;
        return a.item.id.localeCompare(b.item.id);
    });

    return scored.slice(0, limit).map((s) => s.item);
}
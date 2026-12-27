// packages/main/src/libs/loader/probe.ts
//
// 通用 URL 探测 / 测速。**仅负责探测**，与下载器完全解耦。
//
// 语义：
//   - 每个 URL 独立探测；失败 / 超时返回 latencyMs = Infinity；
//   - `sortByLatency` 把可达源按 RTT 升序排；不可达源保留原始顺序
//     并挪到最后（作为最后尝试的 fallback）；
//   - 调用方若需要可进一步按需过滤。
//
// 说明：
//   - 探测默认不设置 UA，避免普通镜像（TUNA / USTC 等）对浏览器 UA
//     启用防盗链并返回 403；
//   - 仅 GitHub 官方 / GitHub 代理 URL 会自动附加浏览器 UA，避免部分
//     GitHub 代理把默认 UA 当爬虫，返回 HTTP 200 + 2KB HTML 拦截页；
//   - 探测响应若为 text/html 会被视为失败，避免把“假成功”排到前面。
//
// 【本轮改动：新增 `GET` 方法】
//   - 历史问题：默认 `GET_RANGE`（带 `Range: bytes=0-0`）与 downloader 首次
//     下载行为（`startAt === 0` 时**不带** `Range`）不一致；
//   - 实测表现：某些镜像（例如 NYIST）对 `Range: bytes=0-0` 返回 `416 Range
//     Not Satisfiable` / `200 + HTML` / 404 等非文件响应 → probe 判其“不可达”；
//     而 downloader 的“无 Range → 200 + 文件”路径能成功 —— 出现
//     "probe 说均不可达、download 却成功"的矛盾（实测日志已现：probe 均
//     不可达，但 downloader 从 NYIST 拿到 17MB tar.gz）；
//   - 修复：新增 `GET` 方法（**无 Range 的 GET**，读完 headers / 首块即
//     cancel），让 probe 的探测行为**与 downloader 首次请求一致**；
//   - 默认仍为 `GET_RANGE`（不改默认，向后兼容既有调用方）。
//
// 【为什么 `GET` 不会下载整个文件】
//   - fetch 的 response body 是流式的：`reader.read()` 读第一 chunk（通常
//     ≤64KB）立即 `reader.cancel()` → 服务端停止发送 → 只浪费 ~64KB；
//   - content-type 在 response headers 里就有 → **不必**读完全文件才识别
//     拦截页；
//   - 即使是大文件（超大 zip / tar），这个 cancel 也会立即释放连接。
//
// 【为什么不让 `probe.ts` 的默认行为变成 `GET`】
//   - `probe.ts` 还可能会被未来的调用方用于「快速确认某 URL 是否支持 Range」；
//   - 把「用哪种探测方式」的判断权交给调用方，比在探针里静默切默认更透明；
//   - 调用方若要与 downloader 对齐，应显式传 `method: "GET"`（`pipeline.ts`
//     的 `#stepProbe` 已这么做）。

import { buildUserAgentHeaders } from "./user-agent.js";

export interface ProbeOptions {
    /** 单个 URL 的探测超时（毫秒），默认 8000。 */
    timeoutMs?: number;
    /** 外部取消信号。 */
    signal?: AbortSignal;
    /** 附加请求头。 */
    headers?: Record<string, string>;
    /**
     * 探测方式。
     *   - `GET_RANGE`（默认）：发 `Range: bytes=0-0`，读 1 字节。兼容性好
     *     ——但**某些镜像对 Range 请求有特殊处理**（如返回 416 / HTML
     *     拦截页），会被误判为"不可达"；
     *   - `GET`：**不带 Range** 的 GET（读完 headers + 首块即 cancel）。与
     *     downloader 首次下载（`startAt === 0`）行为**一致**；推荐用作
     *     "与 downloader 对齐"的主探测方式；
     *   - `HEAD`：HEAD 请求。部分镜像对 HEAD 支持不稳定，慎用。
     */
    method?: "GET_RANGE" | "GET" | "HEAD";
}

export interface ProbeResult {
    url: string;
    /** 成功时 = RTT 毫秒；失败 / 超时 = Infinity。 */
    latencyMs: number;
    reachable: boolean;
    status?: number;
    error?: string;
}

export async function probeOne(
    url: string,
    opts: ProbeOptions = {},
): Promise<ProbeResult> {
    const timeoutMs = opts.timeoutMs ?? 8_000;
    const method = opts.method ?? "GET_RANGE";
    const ac = new AbortController();

    let externalAbortHandler: (() => void) | undefined;
    if (opts.signal) {
        if (opts.signal.aborted) {
            return {
                url,
                latencyMs: Infinity,
                reachable: false,
                error: "aborted",
            };
        }
        externalAbortHandler = () => ac.abort();
        opts.signal.addEventListener("abort", externalAbortHandler, {
            once: true,
        });
    }

    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const start = Date.now();
    try {
        const headers: Record<string, string> = {
            ...buildUserAgentHeaders(url),
            ...(opts.headers ?? {}),
        };
        // 仅 GET_RANGE 请求带 Range 头；GET 是「无 Range」，与 downloader 首次
        // 下载行为一致（见文件头「本轮改动」注释）。
        if (method === "GET_RANGE" && !headers.Range && !headers.range) {
            headers.Range = "bytes=0-0";
        }
        const res = await fetch(url, {
            method: method === "HEAD" ? "HEAD" : "GET",
            headers,
            signal: ac.signal,
            redirect: "follow",
        });
        if (!res.ok && res.status !== 206) {
            throw new Error(`HTTP ${res.status}`);
        }

        const contentType = res.headers.get("content-type") ?? "";
        if (contentType.toLowerCase().includes("text/html")) {
            throw new Error("返回 HTML 页面而非文件（代理被限流或 UA 被识别）");
        }

        // 读第一个 chunk 后立即 cancel —— 避免真的下载整个文件：
        //   - GET_RANGE：服务器已按 Range 只回 1 字节 / 少量字节；
        //   - GET：服务器开始发 → 读 1 chunk 立即 cancel → 停；
        //   - HEAD：无 body。
        //
        // 之前只对 GET_RANGE 做「读 + cancel」，GET 分支一旦引入就**会真的把整个 17MB 读完 → 必须限制。这里把「读 1 chunk + cancel」的逻辑统一到 `GET_RANGE / GET`，用类型守卫判定方法是否带 body（`HEAD` 无 body）。
        if (method !== "HEAD" && res.body) {
            const reader = res.body.getReader();
            await reader.read();
            await reader.cancel().catch(() => undefined);
        }
        return {
            url,
            latencyMs: Date.now() - start,
            reachable: true,
            status: res.status,
        };
    } catch (err) {
        return {
            url,
            latencyMs: Infinity,
            reachable: false,
            error: err instanceof Error ? err.message : String(err),
        };
    } finally {
        clearTimeout(timer);
        if (opts.signal && externalAbortHandler) {
            opts.signal.removeEventListener("abort", externalAbortHandler);
        }
    }
}

/** 并发探测全部 URL；顺序与输入一致。 */
export async function probeUrls(
    urls: readonly string[],
    opts: ProbeOptions = {},
): Promise<ProbeResult[]> {
    return Promise.all(urls.map((u) => probeOne(u, opts)));
}

/**
 * 稳定排序：可达源按 RTT 升序；不可达源保留原始顺序并放最后。
 */
export function sortByLatency(results: readonly ProbeResult[]): ProbeResult[] {
    const indexed = results.map((r, i) => ({ r, i }));
    indexed.sort((a, b) => {
        if (a.r.latencyMs === b.r.latencyMs) return a.i - b.i;
        if (a.r.latencyMs === Infinity) return 1;
        if (b.r.latencyMs === Infinity) return -1;
        return a.r.latencyMs - b.r.latencyMs;
    });
    return indexed.map((x) => x.r);
}
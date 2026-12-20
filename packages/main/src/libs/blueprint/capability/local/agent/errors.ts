// packages/main/src/libs/blueprint/capability/local/agent/errors.ts
//
// 模型调用错误的"面向用户"解释器。
//
// 目标：把一个 LLM/网络层抛出的原始错误，转成一句用户能立刻行动的提示，
// 同时**不丢原始错误**（末尾附 "原始错误：..." 摘要）。
//
// 调用方式（保持一致，避免多处各写一套文案）：
//   import { explainModelError } from "./errors.js";
//   ctx.prj.notify("toast", { type: "error", msg: explainModelError(e), from });
//
// 设计取舍：
//   - 只做"文案解释"，不做重试/降级 —— 那些是上层链路的职责；
//   - 分类按"具体 → 泛化"的顺序匹配，越具体的规则放越前面；
//   - 原始错误摘要截断到 200 字符，避免把整段 HTML 错误页灌进 toast；
//   - 纯函数，无副作用，便于单测与复用（handleFailure / onError / 顶层兜底）。

import { getErrorMessage } from "radashi";

const RAW_ERROR_MAX = 200;

interface ErrorLike {
    statusCode?: unknown;
    status?: unknown;
    url?: unknown;
    responseBody?: unknown;
    cause?: unknown;
}

function readStatus(err: unknown): number | undefined {
    if (!err || typeof err !== "object") return undefined;
    const e = err as ErrorLike;
    const raw = e.statusCode ?? e.status;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    // 有些 provider 把 status 塞进 message 里（如 "Error 404: ..."）
    const m = /(?:^|\D)(\d{3})(?:\D|$)/.exec(getErrorMessage(err));
    if (m) {
        const n = Number(m[1]);
        if (n >= 100 && n <= 599) return n;
    }
    return undefined;
}

function readUrl(err: unknown): string | undefined {
    if (!err || typeof err !== "object") return undefined;
    const v = (err as ErrorLike).url;
    return typeof v === "string" && v ? v : undefined;
}

function shortRaw(err: unknown): string {
    let s = getErrorMessage(err).replace(/\s+/g, " ").trim();
    if (!s) s = String(err ?? "未知错误");
    if (s.length > RAW_ERROR_MAX) s = `${s.slice(0, RAW_ERROR_MAX)}…`;
    return s;
}

function pick(url: string | undefined, fallback: string): string {
    return url ?? fallback;
}

/**
 * 判断消息是否包含任一关键字（不区分大小写）。
 */
function hasAny(msg: string, words: readonly string[]): boolean {
    for (const w of words) {
        if (msg.includes(w)) return true;
    }
    return false;
}

/**
 * 面向用户的模型调用错误解释。
 *
 * @param err 原始错误（APICallError / TypeError / unknown 均可）
 * @param opts.from 调用方标识（agent 名 / 能力名），用于兜底时提示"哪一步失败"
 */
export function explainModelError(
    err: unknown,
    opts: { from?: string } = {},
): string {
    const raw = getErrorMessage(err);
    const msg = raw.toLowerCase();
    const status = readStatus(err);
    const url = readUrl(err);
    const where = opts.from ? `（${opts.from}）` : "";

    // ── 1. 端点路径不对：405 / 404 / Method Not Allowed ────────────────
    // 典型成因：baseURL 少了 / 多了 /v1、/v1beta、/api 等；或端点指向了
    // 网页首页而不是 API 网关。这类错误对小白最懵，必须给具体动作。
    if (
        status === 405 ||
        status === 404 ||
        hasAny(msg, [
            "method not allowed",
            "not found",
            "invalid url",
            "no route",
        ])
    ) {
        const target = pick(url, "模型端点");
        return [
            `模型接口地址可能不对${where}：${target}`,
            "请检查供应商的 Base URL，尝试在末尾加上或去掉 /v1、/v1beta 等版本号后重试。",
            `原始错误：${shortRaw(err)}`,
        ].join("\n");
    }

    // ── 2. 认证 / 权限 ─────────────────────────────────────────────────
    if (
        status === 401 ||
        status === 403 ||
        hasAny(msg, [
            "unauthorized",
            "forbidden",
            "invalid api key",
            "invalid_api_key",
            "api key",
            "authentication",
            "permission",
        ])
    ) {
        return [
            `模型鉴权失败${where}：请检查 API Key 是否正确、是否已过期、是否开通了该模型。`,
            `原始错误：${shortRaw(err)}`,
        ].join("\n");
    }

    // ── 3. 限流 / 额度 ─────────────────────────────────────────────────
    if (status === 429 || hasAny(msg, ["rate limit", "too many requests"])) {
        return [
            `模型请求太频繁${where}：请稍等片刻再试，或检查供应商的速率/额度限制。`,
            `原始错误：${shortRaw(err)}`,
        ].join("\n");
    }
    if (
        hasAny(msg, [
            "insufficient",
            "quota exceeded",
            "balance",
            "payment",
            "billing",
        ])
    ) {
        return [
            `模型额度不足${where}：请检查供应商账户余额或套餐额度。`,
            `原始错误：${shortRaw(err)}`,
        ].join("\n");
    }

    // ── 4. 网络 / 连通性 ───────────────────────────────────────────────
    // 顺序有意放在 4xx 之后：避免把 404 里的 "fetch failed" 之类误判成网络问题。
    if (
        hasAny(msg, [
            "enotfound",
            "econnrefused",
            "econnreset",
            "etimedout",
            "eai_again",
            "getaddrinfo",
            "socket hang up",
            "network",
            "fetch failed",
            "timeout",
            "timed out",
            "certificate",
            "tls",
            "ssl",
        ])
    ) {
        const target = pick(url, "模型端点");
        return [
            `无法连接到模型服务${where}：${target}`,
            "请检查网络是否通畅、是否需要代理、端点域名是否可访问后重试。",
            `原始错误：${shortRaw(err)}`,
        ].join("\n");
    }

    // ── 5. 上下文 / token 超限 ─────────────────────────────────────────
    if (
        hasAny(msg, [
            "context length",
            "maximum context",
            "too many tokens",
            "token limit",
            "prompt is too long",
        ])
    ) {
        return [
            `上下文超出模型上限${where}：请换用上下文更长的模型，或减少历史/输入内容后重试。`,
            `原始错误：${shortRaw(err)}`,
        ].join("\n");
    }

    // ── 6. 其它 5xx / 带状态码的错误 ───────────────────────────────────
    if (typeof status === "number" && status >= 400) {
        const target = pick(url, "模型端点");
        return [
            `模型服务返回异常${where}（HTTP ${status}）：${target}`,
            "请稍后重试；若持续出现，请检查端点地址和供应商服务状态。",
            `原始错误：${shortRaw(err)}`,
        ].join("\n");
    }

    // ── 7. 兜底 ────────────────────────────────────────────────────────
    return [
        `模型调用失败${where}：请检查模型配置、网络与供应商状态后重试。`,
        `原始错误：${shortRaw(err)}`,
    ].join("\n");
}
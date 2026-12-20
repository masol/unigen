import type { ModelOption } from "$types/shared/model.js";
import Logger from "electron-log/main.js";
import { throwUnprocessable } from "../utils/err.js";

const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = "ModelListFetcher/1.0";

export async function listModels(
    baseURL: string,
    apiKey: string,
): Promise<ModelOption[]> {
    // 1. 规范化 baseURL：移除末尾斜杠，避免双斜杠 404
    const normalizedBaseURL = baseURL.replace(/\/+$/, "");
    const url = `${normalizedBaseURL}/models`;

    Logger.error("url=", url)
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
        // 补 User-Agent：部分前置 Cloudflare/WAF 的端点会拒绝无 UA 的请求（403 + HTML）
        "User-Agent": USER_AGENT,
    };
    if (apiKey) {
        headers["Authorization"] = `Bearer ${apiKey}`;
    }

    let response: Response;
    try {
        // 2. fetch 本身 + 超时，捕获网络层 / CORS / 挂起
        response = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
    } catch (error) {
        Logger.debug("fetch 请求失败（网络/CORS/超时）", error);
        throwUnprocessable(
            `网络请求失败: ${error instanceof Error ? error.message : String(error)}`,
        );
    }

    // 3. 非 2xx：区分“可能是 WAF 拦截的 HTML”与普通 API 错误
    if (!response.ok) {
        const contentType = response.headers.get("content-type") ?? "";
        const errorText = await response.text().catch(() => "无法读取响应体");

        Logger.debug(
            `获取模型列表失败: ${response.status} ${response.statusText}`,
            `content-type=${contentType}`,
            errorText.substring(0, 500),
        );

        if (contentType.toLowerCase().includes("text/html")) {
            throwUnprocessable(
                `获取模型列表失败 (HTTP ${response.status}): 响应为 HTML，可能被源站 WAF/CDN 拦截，而非 API Key 或路径错误`,
            );
        }

        throwUnprocessable(
            `获取模型列表失败 (HTTP ${response.status}): ${response.statusText}`,
        );
    }

    // 4. 解析 JSON：用 text() + JSON.parse，保留原始文本用于错误诊断
    let data: unknown;
    try {
        const text = await response.text();
        data = JSON.parse(text);
    } catch (error) {
        Logger.debug("响应体不是有效的 JSON", error);
        throwUnprocessable("响应数据格式错误，无法解析为 JSON");
    }

    // 5. 宽松地提取模型数组：
    //    兼容 { data: [...] }、顶层数组、{ models: [...] }
    const rawList = extractModelArray(data);
    if (!rawList) {
        Logger.debug("返回的 JSON 格式不符合预期（未找到模型数组）", data);
        throwUnprocessable("获取模型列表失败: 返回数据格式不符合预期");
    }

    // 6. 逐条映射：跳过无效条目，不让单条异常导致整批失败
    const models: ModelOption[] = [];
    let skipped = 0;

    for (const entry of rawList) {
        if (
            typeof entry !== "object" ||
            entry === null ||
            typeof (entry as Record<string, unknown>).id !== "string" ||
            (entry as Record<string, unknown>).id === ""
        ) {
            skipped++;
            continue;
        }
        models.push({
            id: (entry as Record<string, unknown>).id as string,
        });
    }

    if (skipped > 0) {
        Logger.debug(`listModels: 跳过了 ${skipped} 个格式无效的模型条目`);
    }

    return models;
}

/**
 * 从多种常见响应结构中提取模型数组。
 * 返回 null 表示未找到任何可识别的数组结构。
 */
function extractModelArray(data: unknown): unknown[] | null {
    if (Array.isArray(data)) {
        return data;
    }

    if (typeof data !== "object" || data === null) {
        return null;
    }

    const record = data as Record<string, unknown>;

    if (Array.isArray(record.data)) {
        return record.data;
    }

    if (Array.isArray(record.models)) {
        return record.models;
    }

    return null;
}
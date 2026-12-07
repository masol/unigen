/**
 * 统一的错误类型，让上层（AI 工具层）能基于 `kind` 区分处理策略：
 *
 * - `timeout` / `network`：建议重试；
 * - `http`：按 `status` 区分用户输入问题（4xx）与服务端问题（5xx）；
 * - `service`：HTTP 200 但业务 `code !== 200`，通常是服务端逻辑拒绝；
 * - `invalid-response`：返回体不符合协议；
 * - `invalid-input`：本地参数校验失败（如搜索关键词为空）。
 */
export type SkillApiErrorKind =
    | 'timeout'
    | 'network'
    | 'http'
    | 'service'
    | 'invalid-response'
    | 'invalid-input';

export class SkillApiError extends Error {
    readonly kind: SkillApiErrorKind;

    /** `http` 时为响应状态码，其余情况为 0 或业务 code。 */
    readonly status: number;

    constructor(kind: SkillApiErrorKind, status: number, message: string) {
        super(message);
        this.name = 'SkillApiError';
        this.kind = kind;
        this.status = status;
    }
}
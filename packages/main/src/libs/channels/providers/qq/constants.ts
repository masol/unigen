// packages/main/src/libs/channels/providers/qq/constants.ts
/**
 * QQ 通道模块内部常量。
 *
 * 集中定义，避免散落在多个文件中的"魔法数字"。
 */

/** 外部硬超时：扫码流程的用户侧有效期（防止 connector 阻塞不结束）。 */
export const POLL_EXTERNAL_TIMEOUT_MS = 15 * 60 * 1000;

/** 消息缓存容量上限（供 `send()` 与 `getRecentMessages()` 使用）。 */
export const DEFAULT_MESSAGE_CACHE_SIZE = 1000;

/** 凭据落盘文件名。 */
export const CREDENTIALS_FILE = 'credentials.json';
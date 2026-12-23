/**
 * 与 main 侧 RPC_CLARIFY_MODE 保持一致。
 * 不能从 main 导入常量，这里重新定义。
 */
export const RPC_CLARIFY_MODE = "rpc" as const;

export const CRPC_METHOD_PING = "ping" as const;
export const CRPC_METHOD_OPENPROJECT = "openproject" as const;
export const CRPC_METHOD_SENDMESSAGE = "sendmessage" as const;
export const CRPC_METHOD_QUERYSENDSTATUS = "querysendstatus" as const;
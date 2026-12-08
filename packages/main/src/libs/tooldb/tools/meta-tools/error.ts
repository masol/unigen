// packages/main/src/libs/tooldb/tools/meta-tools/error.ts
/**
 * 从 unknown 提取人类可读错误信息。
 *
 * catch 到的值不一定是 Error；统一转成字符串，避免调用处重复三元判断。
 */
export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
import { safeInstallDirName } from '../archive.js';

export function assertSafeProjectTypeId(id: string): string {
    const normalized = id.trim();
    if (!normalized || normalized !== safeInstallDirName(normalized)) {
        throw new Error(`项目类型 id 非法: ${id}`);
    }
    return normalized;
}
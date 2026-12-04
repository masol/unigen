// packages/main/src/libs/loader/project-type/id.ts
import { safeInstallDirName } from '../archive.js';

const RESERVED_PROJECT_TYPE_IDS = new Set(['blank']);

export function assertSafeProjectTypeId(id: string): string {
    const normalized = id.trim();
    if (!normalized || normalized !== safeInstallDirName(normalized)) {
        throw new Error(`项目类型 id 非法: ${id}`);
    }
    return normalized;
}

/**
 * 拒绝保留 id。
 *
 * 保留 id（如 `blank`）直通用 agent 场景，禁止通过任何用户侧入口（安装 zip、
 * 从项目发布）写入 kcPath，避免遮蔽内置类型或造成语义冲突。
 */
export function assertProjectTypeIdNotReserved(id: string): void {
    const normalized = id.trim();
    if (RESERVED_PROJECT_TYPE_IDS.has(normalized)) {
        throw new Error(
            `项目类型 id「${normalized}」为保留标识，不允许安装或覆盖`,
        );
    }
}
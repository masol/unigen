// packages/main/src/libs/channels/providers/qq/credentials.ts
/**
 * QQ 凭据持久化（`<storageDir>/credentials.json`）。
 *
 * 只接受 `storageDir` 参数，不感知 QQChannel 实例；方便单测与
 * 未来「主动解除关联」功能复用。
 */
import { ensureDir } from 'fs-extra';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CREDENTIALS_FILE } from './constants.js';
import type { QQCredentials } from './types.js';

/** 读取凭据；缺失 / 不合法 → 返回 null。 */
export async function loadCredentials(
    storageDir: string,
): Promise<QQCredentials | null> {
    const path = join(storageDir, CREDENTIALS_FILE);
    try {
        const raw = await readFile(path, 'utf8');
        const parsed = JSON.parse(raw) as Partial<QQCredentials>;
        if (
            typeof parsed.appId === 'string' &&
            parsed.appId.length > 0 &&
            typeof parsed.appSecret === 'string' &&
            parsed.appSecret.length > 0
        ) {
            return {
                appId: parsed.appId,
                appSecret: parsed.appSecret,
            };
        }
        return null;
    } catch {
        return null;
    }
}

/** 写入凭据；目录会被自动创建。 */
export async function saveCredentials(
    storageDir: string,
    creds: QQCredentials,
): Promise<void> {
    await ensureDir(storageDir);
    const path = join(storageDir, CREDENTIALS_FILE);
    await writeFile(path, JSON.stringify(creds, null, 2), 'utf8');
}
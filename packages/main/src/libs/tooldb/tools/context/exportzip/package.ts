// packages/main/src/libs/tooldb/tools/context/exportzip/package.ts
import { createArchive } from '$libs/loader/archive.js';
import fsExtra from 'fs-extra';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TMP_PREFIX } from './constants.js';
import { readPacIndexMeta, writeProjectTypeMeta } from './meta.js';
import { resolveAgentSourceDir } from './source.js';

export interface BuiltAgentPackage {
    packageId: string;
    sourceDir: string;
    tmpRoot: string;
    zipPath: string;
    title: string;
    detail: string;
    icon: string;
}

/**
 * 将 agent 源目录打包为一个可安装的项目模板 zip。
 *
 * 包结构：
 *   <zip root>/
 *     pac/
 *       index.md
 *       ...
 *     type.json
 *     entry.json
 *
 * 说明：
 * - 源目录内容整体视为 pac 内容，等价于 export command 的 --dir 模式；
 * - 不导出 entry / res / capa / metag 等 prjdb 内容；
 * - 类型 id 每次使用 randomUUID()，不接受外部指定。
 */
export async function buildAgentPackage(
    projectPath: string,
    sourceDirArg?: string,
): Promise<BuiltAgentPackage> {
    const sourceDir = await resolveAgentSourceDir(projectPath, sourceDirArg);
    const packageId = randomUUID();
    const tmpRoot = await fs.mkdtemp(join(tmpdir(), TMP_PREFIX));

    try {
        const packageDir = join(tmpRoot, packageId);
        const pacDir = join(packageDir, 'pac');

        await fsExtra.ensureDir(pacDir);
        await fsExtra.copy(sourceDir, pacDir);

        const pacMeta = await readPacIndexMeta(packageDir);
        const meta = await writeProjectTypeMeta(
            packageDir,
            packageId,
            pacMeta,
        );

        const zipPath = join(tmpRoot, `${packageId}.zip`);
        await createArchive({
            outputPath: zipPath,
            sourcePath: packageDir,
        });

        return {
            packageId,
            sourceDir,
            tmpRoot,
            zipPath,
            ...meta,
        };
    } catch (e) {
        await fs
            .rm(tmpRoot, { recursive: true, force: true })
            .catch(() => undefined);
        throw e;
    }
}
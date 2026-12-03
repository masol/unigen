// 说明:本地能力通过 orpc 调用 Electron main 进程。
// client 的实际导入路径以你项目为准(常见为 $lib/orpc)。
// 各 procedure 名称(install / uninstall)请与 router 对齐。
import { safeApi } from '$lib/utils/api';
import type { ProjectType, RemoteProjectType } from './types';

/** 远程能力尚未开放时抛出,供 UI 呈现「即将上线」。 */
export class FeatureNotSupportedError extends Error {
    constructor(message = '该功能尚未支持') {
        super(message);
        this.name = 'FeatureNotSupportedError';
    }
}

/** 读取本机已安装的项目类型(main 进程扫描插件目录)。 */
export async function fetchInstalledProjectTypes(
    bForce?: boolean,
): Promise<ProjectType[]> {
    const result = await safeApi().prjtype.list(bForce);
    return (result ?? []) as ProjectType[];
}

/** 弹出文件选择框，选择项目类型 zip。取消或失败时返回 null。 */
export async function pickProjectTypeZip(): Promise<string | null> {
    try {
        const paths = await safeApi().system.openFile({
            filters: [{ name: 'Zip', extensions: ['zip'] }],
            multi: false,
        });
        return paths[0] ?? null;
    } catch {
        return null;
    }
}

/** 安装指定 zip 项目类型。main 进程会在同名冲突时通过 UI_clarify 询问覆盖。 */
export async function installProjectTypeFromZip(
    zipPath: string,
): Promise<{ canceled: boolean; type?: ProjectType }> {
    const result = await safeApi().prjtype.install({ zipPath });
    return (result ?? { canceled: true }) as {
        canceled: boolean;
        type?: ProjectType;
    };
}

/** 卸载指定项目类型。 */
export async function uninstallProjectType(id: string): Promise<boolean> {
    return await safeApi().prjtype.uninstall({ id });
}

/** 在系统文件管理器中打开本机插件目录。 */
export async function openInstallDirectory(): Promise<void> {
    const basePath = await safeApi().system.getPath({
        name: 'kc',
        create: true,
    });
    await safeApi().system.showItemInFolder({
        path: basePath,
    });
}

/**
 * 远程检索——直接把关键词交给服务器处理。
 * 当前后端未实现,统一抛出 FeatureNotSupportedError。
 */
export async function searchRemoteProjectTypes(
    _query: string,
): Promise<RemoteProjectType[]> {
    throw new FeatureNotSupportedError('在线项目类型即将上线');
}
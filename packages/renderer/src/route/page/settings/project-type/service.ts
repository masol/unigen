// packages/renderer/src/route/page/settings/project-type/service.ts
// 说明:本地能力通过 orpc 调用 Electron main 进程。
// client 的实际导入路径以你项目为准(常见为 $lib/orpc)。
// 各 procedure 名称(install / uninstall / exportZip)请与 router 对齐。
import { safeApi } from '$lib/utils/api';
import type {
    ExportProjectTypeResult,
    InstallProjectTypeResult,
    UninstallProjectTypeResult,
} from '@app/main/types';
import Logger from 'electron-log/renderer.js';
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
    Logger.debug("fetchInstalledProjectTypes result=", result);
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

/**
 * 安装指定 zip 项目类型。
 *
 * main 进程会在同名冲突或覆盖内置版本时通过 UI_clarify 询问；
 * 返回结果中的 `shadowedBuiltin` 为 true 时，UI 应使用 warning 提示
 * “已覆盖内置项目类型，卸载自定义版本后可恢复”。
 */
export async function installProjectTypeFromZip(
    zipPath: string,
): Promise<InstallProjectTypeResult> {
    const result = await safeApi().prjtype.install({ zipPath });
    return (result ?? { canceled: true }) as InstallProjectTypeResult;
}

/**
 * 卸载指定项目类型。
 *
 * 返回**删除后重新可见**的项目类型（通常是被 kcPath 版本遮蔽的 resourcePath
 * 内置版本）；调用方应把返回值补回当前列表。
 */
export async function uninstallProjectType(
    id: string,
): Promise<UninstallProjectTypeResult | null> {
    return await safeApi().prjtype.uninstall({ id });
}

/**
 * 导出（写入）本机已安装的项目类型为 zip。
 *
 * 保存位置由主进程 `dialog.showSaveDialog` 决定（Electron 中没有可用的
 * `<input type="file">` save dialog，`webUtils.getPathForFile` 只能读）。
 * 用户取消时 `canceled: true`，不触发压缩。
 *
 * **注意**：这是**导出**语义（本地写文件），不是“下载”。
 */
export async function exportProjectTypeToZip(
    id: string,
    name: string
): Promise<ExportProjectTypeResult> {
    return await safeApi().prjtype.exportZip({ id, name });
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
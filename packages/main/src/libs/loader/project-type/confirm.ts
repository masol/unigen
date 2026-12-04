import type { IProjectContext } from '$libs/project/type.js';
import { user_confirm } from '$libs/utils/ui/confirm.js';
import type { ProjectType } from '$types/shared/template/prjtype.js';

export interface ConfirmProjectTypeOverwriteOptions {
    /** 目标 id 已存在同名自定义版本或目标安装目录，本次操作会替换它。 */
    replacingExisting?: boolean;
    /** 目标 id 在 resourcePath 下存在内置版本，本次写入会覆盖其显示。 */
    shadowsBuiltin?: boolean;
    /** 操作类型，仅用于用户文案。 */
    action?: 'install' | 'publish';
}

function buildMessage(
    type: Pick<ProjectType, 'name' | 'id'>,
    options: ConfirmProjectTypeOverwriteOptions,
): string {
    const actionLabel = options.action === 'publish' ? '发布' : '安装';
    const replacingExisting = options.replacingExisting === true;
    const shadowsBuiltin = options.shadowsBuiltin === true;

    if (shadowsBuiltin && replacingExisting) {
        return `项目类型「${type.name}」(${type.id}) 已存在，且检测到同 ID 的内置项目类型。继续${actionLabel}会覆盖现有同名版本或目录，并继续覆盖内置版本的显示；卸载该自定义版本后可恢复内置版本。是否继续？`;
    }

    if (shadowsBuiltin) {
        return `检测到同 ID 的内置项目类型（${type.id}）。继续${actionLabel}会写入自定义版本并覆盖内置版本的显示；卸载该自定义版本后可恢复内置版本。是否继续？`;
    }

    return `项目类型「${type.name}」(${type.id}) 已存在，是否覆盖？`;
}

export async function confirmProjectTypeOverwrite(
    prj: IProjectContext,
    type: Pick<ProjectType, 'name' | 'id'>,
    options: ConfirmProjectTypeOverwriteOptions = {},
): Promise<boolean> {
    const shadowsBuiltin = options.shadowsBuiltin === true;

    const answer = await user_confirm(prj, {
        message: buildMessage(type, options),
        title: shadowsBuiltin ? '覆盖内置项目类型？' : '确认覆盖吗？',
        variant: 'question',
        destructive: true,
    });

    return answer;
}
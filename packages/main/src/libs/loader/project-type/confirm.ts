import type { IProjectContext } from '$libs/project/type.js';
import { user_confirm } from '$libs/utils/ui/confirm.js';
import type { ProjectType } from '$types/shared/template/prjtype.js';

export async function confirmProjectTypeOverwrite(
    prj: IProjectContext,
    type: Pick<ProjectType, 'name' | 'id'>,
): Promise<boolean> {
    const answer = await user_confirm(prj, {
        message: `项目类型「${type.name}」(${type.id}) 已存在，是否覆盖？`,
        title: "'确认覆盖吗？'",
        variant: "question",
        destructive: true
    });

    return answer;
}
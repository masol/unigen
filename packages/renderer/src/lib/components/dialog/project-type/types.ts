import type { ProjectType } from '@app/main/types';
export type { ProjectType };

/** 工作流工坊类型的固定 id，永远无条件可选 */
export const BLANK_PROJECT_TYPE_ID = 'blank';

/** 工作流工坊类型定义（本地内置，不依赖服务器返回） */
export const BLANK_PROJECT_TYPE: ProjectType = {
    id: BLANK_PROJECT_TYPE_ID,
    name: '空白团队',
    description: '无预置岗位，从零搭自己的团队。',
    icon: 'IconSquarePlus',
};

/** 「新建项目」对话框的返回值 */
export interface CreateProjectResult {
    /** 用户最终选中的团队模板 id */
    typeId: string;
    /** 用户填写的项目名称（已 trim，非空） */
    name: string;
    /**
     * 用户通过「浏览」显式选定的项目存放目录（绝对路径）。
     * 未选择时省略该字段，由上层按 task_dir 等默认规则落位。
     */
    path?: string;
}
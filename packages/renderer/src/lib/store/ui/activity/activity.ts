import DynEntry from '$lib/components/dyn/Entry.svelte';
import PacExplorerHeader from '$lib/components/leftside/file/file.header.svelte';
import PacExplorerBody from '$lib/components/leftside/file/file.list.svelte';
import { fileStore } from '$lib/components/leftside/file/file.store.svelte';

import ModelCfgHeader from '$lib/components/leftside/model-config/ModelConfigHeader.svelte';
import ModelCfgManager from '$lib/components/leftside/model-config/model-config.svelte';

import SessionHeader from '$lib/components/leftside/session/session.header.svelte';
import SessionManager from '$lib/components/leftside/session/session.list.svelte';
import { configStore } from '$lib/store/config.svelte';
import { modelConfigStore } from '$lib/store/local/model-config.store.svelte';
import { sessionStore } from '$lib/store/local/session.store.svelte';
import type { BlueprintFilters, ProjectActivityData } from '@app/main/types';
import { layoutStore } from '../layout.svelte';
import type { IValueService } from './type';
import { ValueService } from './value-service.svelte';

/**
 * 左侧 Activity 与命令 ID 的映射。
 *
 * 这里不直接写死到 label 里，而是通过 getter 在读取 label 时动态查询
 * KeybindConfig，从而在用户修改快捷键后，tooltip 能跟随更新。
 */
const ACTIVITY_HOTKEY_COMMANDS = {
    'session-manager': 'appearance.showSession',
    'model-config': 'appearance.showModelConfig',
    'pac-editor': 'appearance.showPacEditor',
} as const;

function activityLabelWithHotkey(label: string, commandId: string): string {
    const hotkey = configStore.keybinding.getHotkeyForCommand(commandId);
    return hotkey ? `${label} (${hotkey})` : label;
}

/**
 * 项目级活动容器。
 *
 * 注意：本类**不持有**可变的项目元信息（icon / title / detail）。
 * 那些值统一由 `projectStore` 的 `$state` 字段持有，作为单一数据源。
 * 这里只保留构造期快照（welcome / blueprintFilters / mediaFields / statusText）
 * 和活动面板的注册逻辑，保证本身无状态、可被安全复用。
 */
export class ProjectActivity {
    readonly statusText: string;

    readonly service: IValueService;
    readonly welcome: string | undefined;

    /**
     * 蓝图（术语表/元术语表/能力表）名称候选。
     * 由 main 下发的项目级配置，UI 层通过 projectStore.activity?.blueprintFilters 读取。
     * undefined = 不提供候选（工具栏退回纯文本输入）。
     */
    readonly blueprintFilters: BlueprintFilters | undefined;

    /**
     * 媒体资源字段白名单（如 ["image_path","audio_path"]）。
     * 编辑器读取 JSON 后，按此白名单筛出"素材"下拉。
     * 空数组 = 不渲染素材下拉。UI 层通过 projectStore.activity?.mediaFields 读取。
     */
    readonly mediaFields: string[];

    /**
     * 为项目区添加内建 activity。
     */
    private addInternalActivity() {
        layoutStore.addActivity({
            id: "session-manager",
            icon: "IconMessageChatbot",
            get label() {
                return activityLabelWithHotkey("会话管理", ACTIVITY_HOTKEY_COMMANDS["session-manager"]);
            },
            component: SessionManager,
            header: SessionHeader,
            // 运行中会话数：与「对话设置」的 overrideCount badge 风格一致
            // （同一 layoutStore 机制），数字由 activity 条目组件负责 0 隐藏与 99+ 折叠。
            badge: () => sessionStore.runningSessionCount,
        })
        layoutStore.addActivity({
            id: "model-config",
            icon: "IconMessageCircleCog",
            get label() {
                return activityLabelWithHotkey("对话设置", ACTIVITY_HOTKEY_COMMANDS["model-config"]);
            },
            component: ModelCfgManager,
            header: ModelCfgHeader,
            badge: () => modelConfigStore.overrideCount,
        })
        layoutStore.addActivity({
            id: "pac-editor",
            icon: "IconListDetails",
            get label() {
                return activityLabelWithHotkey("AI的工作指南", ACTIVITY_HOTKEY_COMMANDS["pac-editor"]);
            },
            component: PacExplorerBody,
            header: PacExplorerHeader,
            // 文件总数角标：由 fileStore.fileCount（$derived 遍历树）提供。
            // 边界（0 隐藏、99+ 折叠）由 activity 条目组件的 resolveBadge 统一处理，
            // 与「会话管理」「对话设置」保持一致的展示语义。
            badge: () => fileStore.fileCount,
        })
    }

    constructor(data: ProjectActivityData) {
        this.clearTop();
        this.statusText = data.statusText;
        this.welcome = data.welcome;

        // ── 项目级配置：只做持有，不反向调用任何 UI/route store ──
        this.blueprintFilters = data.blueprintFilters;
        this.mediaFields = data.mediaFields ?? [];

        this.service = new ValueService();

        this.addInternalActivity();
        data.activities?.forEach(act => {
            layoutStore.addActivity({
                id: act.id,
                icon: act.icon,
                label: act.label,
                component: DynEntry,
                props: {
                    ast: act.panel,
                    service: this.service
                }
            })
        })
    }

    clearTop() {
        const ids = layoutStore.topActivities.map((item) => item.id);
        ids.forEach((id) => {
            layoutStore.removeActivity(id)
        })
    }

    close() {

    }
}
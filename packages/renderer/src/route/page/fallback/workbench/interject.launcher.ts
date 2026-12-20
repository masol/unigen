// packages/renderer/src/route/page/fallback/workbench/interject.launcher.ts
//
// 插话对话框启动器。
//
// 分层职责：
//   - 这是**唯一**同时触碰「dialogStore + route 组件」与「messageStore」的地方；
//   - messageStore 不能 import route 子目录组件，故启动对话框只能由 route 层发起；
//   - 反过来，对话框组件不直接调用 dispatchInterject —— 成功 / 失败由
//     messageStore.interject() 统一处理（校验、反查、toast、清草稿）。
//
// 定位策略：
//   - 上层（TraceNode）只需要 traceId；
//   - 本启动器据 traceId 反查商店里的草稿（上次编辑内容），
//     未命中则用**全空**默认草稿（不预选固定指令、不预置工具/技能/附件——
//     插话本次的附加能力必须独立于会话级输入栏）；
//   - agent 展示名一并取出，透传给 InterjectDialog 用于标题，让用户清楚
//     "打断的是哪个 agent"。

import { messageStore } from "$lib/store/local/msg.svelte";
import type { InterjectDraft } from "$lib/store/local/msg/interject";
import { dialogStore } from "$lib/store/ui/dialog.svelte";
import InterjectDialog from "./chat-input/InterjectDialog.svelte";

/**
 * 打开插话对话框。
 *
 * 流程：
 *   1. 校验 agent 是否仍可插话（避免"图标可见但点击时任务已结束"）；
 *   2. 从 store 读已有草稿，命中则复用；否则构造**全空**默认草稿；
 *   3. 拿到 agent 展示名（优先 agent.name，回退 title），透传给弹窗标题；
 *   4. safeShow(InterjectDialog) 拿回用户最终草稿（null 表示取消）；
 *   5. 有草稿时转交 messageStore.interject 完成发送；
 *   6. 失败仅由 store 侧 toast 提示，本函数不再重复提示。
 *
 * 返回值只对调试有意义，UI 侧不依赖。
 */
export async function openInterjectDialog(traceId: string): Promise<void> {
    if (!traceId) return;

    if (!messageStore.isAgentInterjectable(traceId)) {
        // 图标偶发可见但点进来时任务已结束——用一次温和提示，
        // 不再弹对话框（避免"打开就报错"的体验断裂）。
        const { toast } = await import("svelte-sonner");
        toast.warning("该 Agent 已结束运行，无法插话");
        return;
    }

    // 拿到目标 agent 的展示名，用于弹窗标题里告诉用户"打断谁"。
    // 拿不到也不阻断：弹窗标题会退化为不带名的版本。
    const agentName = messageStore.getAgentDisplayName(traceId);

    const existing = messageStore.interjectDrafts[traceId];
    const defaultDraft: InterjectDraft = existing
        ? {
            ...existing,
            // 兼容旧草稿：老版本草稿可能缺 files 字段。
            files: existing.files ?? [],
        }
        : {
            traceId,
            content: "",
            fixedCommandIds: [],
            tools: [],
            skills: [],
            files: [],
        };

    const result = await dialogStore.safeShow(
        InterjectDialog,
        {
            draft: defaultDraft,
            agentName,
            // 实时落盘：让用户中途关闭对话框后仍能保留输入 / 已选项。
            // 显式标注参数类型，避免 safeShow 泛型推断失败导致 any。
            onDraftChange: (next: InterjectDraft) =>
                messageStore.setInterjectDraft(next),
        },
        {
            size: "xl6",
            closeOnEscape: true,
            persistent: true,
            showCloseButton: true,
        },
    );

    // 用户取消 / ESC / 关闭按钮关闭 —— 草稿已通过 onDraftChange 落盘，
    // 不触发任何提交动作。
    if (!result) return;

    // 交给 store 完成权威校验 / 反查 / 发送；成功与失败提示均在 store 侧。
    await messageStore.interject(result);
}
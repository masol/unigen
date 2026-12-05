import ClarifyDialog from "$lib/components/dialog/ClarifyDialog.svelte";
import { sessionStore } from "$lib/store/local/session.store.svelte";
import { projectStore } from "$lib/store/project.svelte";
import { dialogStore } from "$lib/store/ui/dialog.svelte";
import { safeApi } from "$lib/utils/api";
import evtbus from "$lib/utils/evtbus";
import { handleConfirmClarify } from "./confirm";

export function setupClarify() {
    // 单一入口：clarify 通道只注册一个 listener，内部按 mode 分发。
    // confirm 是 clarify 的专用模式，处理逻辑拆在 confirm.ts，但注册点不拆。
    evtbus.on("clarify", async ({ question, uuid, options, mode, sid }) => {
        if (mode === "confirm") {
            await handleConfirmClarify({ question, uuid, options });
            return;
        }
        // 在显示之前，请求聚焦回窗口。但是不切换session了，只需要聚焦回窗口即可。
        if (sid) {
            const sess = sessionStore.getSession(sid)
            safeApi().project.notify_user({
                sid,
                msg: `项目${projectStore.name}中的任务${sess?.title},AI需要您提供额外信息`,
                current: sid === sessionStore.activeSessionId,
                duration: 15000,
            }).catch(console.log)
        }

        const content = await dialogStore.safeShow(
            ClarifyDialog,
            {
                question,
                options,
            },
            {
                size: "xl6",
                closeOnEscape: false,
                persistent: true,
                showCloseButton: true
            },
        );

        await safeApi().project.clarify({
            uuid,
            answer: content ?? "",
        });
    });
}
import ClarifyDialog from "$lib/components/dialog/ClarifyDialog.svelte";
import { dialogStore } from "$lib/store/ui/dialog.svelte";
import { safeApi } from "$lib/utils/api";
import evtbus from "$lib/utils/evtbus";
import { handleConfirmClarify } from "./confirm";

export function setupClarify() {
    // 单一入口：clarify 通道只注册一个 listener，内部按 mode 分发。
    // confirm 是 clarify 的专用模式，处理逻辑拆在 confirm.ts，但注册点不拆。
    evtbus.on("clarify", async ({ question, uuid, options, mode }) => {
        if (mode === "confirm") {
            await handleConfirmClarify({ question, uuid, options });
            return;
        }

        const content = await dialogStore.safeShow(
            ClarifyDialog,
            {
                question,
                options,
            },
            { size: "xl" },
        );

        await safeApi().project.clarify({
            uuid,
            answer: content ?? "",
        });
    });
}
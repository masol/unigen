import TextInputDialog from "$lib/components/dyn/dialog/TextInputDialog.svelte";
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

        const extHints =
            options && options.length > 0
                ? "可以从右上方的“插入片段”确定模板，然后修改确定。"
                : "可以回应“你自行补充一切细节吧。”";

        const content = await dialogStore.safeShow(
            TextInputDialog,
            {
                title: "请澄清细节",
                description: question,
                options,
                placeholder: `回答上面的问题，${extHints}`,
            },
            { size: "xl" },
        );

        await safeApi().project.clarify({
            uuid,
            answer: content ?? "",
        });
    });
}
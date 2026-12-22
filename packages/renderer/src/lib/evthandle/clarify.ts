import ClarifyDialog from "$lib/components/dialog/ClarifyDialog.svelte";
import { sessionStore } from "$lib/store/local/session.store.svelte";
import { dialogStore } from "$lib/store/ui/dialog.svelte";
import { safeApi } from "$lib/utils/api";
import evtbus from "$lib/utils/evtbus";
import Logger from "electron-log/renderer.js";
import { ASK_SECRET_CLARIFY_MODE, handleAskSecretClarify } from "./askSecret";
import { handleConfirmClarify } from "./confirm";
import { RPC_CLARIFY_MODE } from "./crpc/constants";
import { handleCrpcClarify } from "./crpc/handleCrpcClarify";

export function setupClarify() {
    // 单一入口：clarify 通道只注册一个 listener，内部按 mode 分发。
    // 专用模式（confirm / ask_secret / rpc）的处理逻辑拆到各自文件，但注册点不拆。
    evtbus.on("clarify", async ({ question, uuid, options, mode, sid }) => {
        if (mode === "confirm") {
            await handleConfirmClarify({ question, uuid, options });
            return;
        }

        if (mode === ASK_SECRET_CLARIFY_MODE) {
            await handleAskSecretClarify({ question, uuid, options });
            return;
        }

        if (mode === RPC_CLARIFY_MODE) {
            await handleCrpcClarify({ question, uuid, options });
            return;
        }

        // 在显示之前，请求聚焦回窗口。但是不切换session了，只需要聚焦回窗口即可。
        if (sid) {
            const sess = sessionStore.getSession(sid);
            safeApi().project.notify_user({
                // sid,
                msg: `任务${sess?.title}:AI需要您提供额外信息`,
                // current: sid === sessionStore.activeSessionId,
                duration: 15000,
            }).catch(Logger.error);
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
                showCloseButton: true,
            },
        );

        await safeApi().project.clarify({
            uuid,
            answer: content ?? "",
        });
    });
}
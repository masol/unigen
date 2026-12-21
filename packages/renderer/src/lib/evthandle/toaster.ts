import evtbus from "$lib/utils/evtbus";
import Logger from "electron-log/renderer.js";
import { toast } from "svelte-sonner";

export function setupToaster() {

    // @todo: 服务器调用的 toast 事件。
    evtbus.on("toast", async ({ type, msg, from }) => {
        const finalMsg = from ? `${from}::${msg}` : msg;
        switch (type) {
            case 'error':
                toast.error(finalMsg);
                break;
            case 'success':
                toast.success(finalMsg);
                break;
            case 'info':
                toast.info(finalMsg, {
                    duration: Infinity,
                    position: "bottom-center"
                });
                break;
            case 'warning':
                toast.warning(finalMsg);
                break;
            case 'message':
                toast.message(finalMsg);
                break;
            case 'loading':
                toast.loading(finalMsg);
                break;
            default:
                Logger.warn("未支持的toast类型:", type, msg);
        }
    })
}
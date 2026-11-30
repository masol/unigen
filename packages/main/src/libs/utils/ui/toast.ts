import type { IProjectContext } from "$libs/project/type.js";


export function toast(prj: IProjectContext, type: "error" | "success" | "info" | "warning" | "message" | "loading", msg: string, from?: string) {
    prj.notify("toast", {
        type,
        msg,
        from
    });
}


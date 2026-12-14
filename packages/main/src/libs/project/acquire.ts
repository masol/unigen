import { getCurrentProject } from "$libs/utils/api/index.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { getRunnerContextWithNull } from "./controllers/tls.js";
import { IProjectContext } from "./type.js";

export function acquireProjectWithNull(): IProjectContext | null {
    const prj = getCurrentProject();
    const ctx = getRunnerContextWithNull();
    return ctx?.prj || prj || null;
}

export function acquireProject(): IProjectContext {
    const currentPrj = acquireProjectWithNull();
    if (!currentPrj) {
        throwUnprocessable("无法获取当前项目对象.")
    }
    return currentPrj;
}
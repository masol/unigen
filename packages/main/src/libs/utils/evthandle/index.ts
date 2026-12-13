import { setupMcpHandle } from "./bootmcp.js";


// @todo: 需要确保一次吗？防止多次注册，导致多次调用？ tree-shake?
export function setupEvthandle() {
    setupMcpHandle();
}
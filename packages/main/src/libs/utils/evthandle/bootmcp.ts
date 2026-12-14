import { bootMcpTools } from "$libs/mcp/sync.js";
import evtbus from "../evtbus.js";
import { appLife } from "../tapable/applife.js";


export function setupMcpHandle() {
    evtbus.on("config:mcpChanged", ({ mcpcfg }) => {
        bootMcpTools(appLife.mcpRoute, appLife.globalToolDB, mcpcfg)
    });
}
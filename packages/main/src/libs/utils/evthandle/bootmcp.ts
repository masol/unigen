import { mcpRoute } from "$libs/mcp/index.js";
import { bootMcpTools } from "$libs/mcp/sync.js";
import { globalToolDB } from "$libs/tooldb/globaltooldb.js";
import evtbus from "../evtbus.js";


export function setupMcpHandle() {
    evtbus.on("config:mcpChanged", ({ mcpcfg }) => {
        bootMcpTools(mcpRoute, globalToolDB, mcpcfg)
    });
}
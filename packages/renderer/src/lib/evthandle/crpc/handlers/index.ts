import {
    CRPC_METHOD_OPENPROJECT,
    CRPC_METHOD_PING,
    CRPC_METHOD_QUERYSENDSTATUS,
    CRPC_METHOD_SENDMESSAGE,
} from "../constants";
import type { CrpcHandler } from "../protocol";
import { openprojectHandler } from "./openproject";
import { pingHandler } from "./ping";
import { querySendStatusHandler } from "./querysendstatus";
import { sendMessageHandler } from "./sendmsg";

export const crpcHandlers: Readonly<Record<string, CrpcHandler>> = {
    [CRPC_METHOD_PING]: pingHandler as CrpcHandler,
    [CRPC_METHOD_OPENPROJECT]: openprojectHandler as CrpcHandler,
    [CRPC_METHOD_SENDMESSAGE]: sendMessageHandler,
    [CRPC_METHOD_QUERYSENDSTATUS]: querySendStatusHandler,
};
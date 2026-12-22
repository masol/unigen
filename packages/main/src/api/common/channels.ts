import { channelsOrpc } from '$libs/channels/index.js';

export default {
    setAgentDir: channelsOrpc.setAgentDir,
    qrLoginURL: channelsOrpc.qrLoginURL,
    cancelLogin: channelsOrpc.cancelLogin,
    getRunningSnapshot: channelsOrpc.getRunningSnapshot,
    sendMessage: channelsOrpc.sendMessage,
};
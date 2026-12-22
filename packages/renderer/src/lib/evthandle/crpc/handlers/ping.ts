import { windowStore } from "$lib/store/window.svelte";
import type { CrpcHandler } from "../protocol";

export const pingHandler: CrpcHandler = () => {
    return {
        pong: true,
        ready: windowStore.ready
    }
};
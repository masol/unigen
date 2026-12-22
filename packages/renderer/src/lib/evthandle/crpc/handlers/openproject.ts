import { projectStore } from "$lib/store/project.svelte";
import type { NormalResponse } from "@app/main/types";
import type { CrpcHandler } from "../protocol";

export const openprojectHandler: CrpcHandler<{ path: string }, NormalResponse> =
    async function ({ path }) {
        // @todo: 不需要严密检查吧？
        const success = await projectStore.open(path)
        return {
            success
        }
    };
// packages/main/src/libs/tooldb/tools/context/exportzip/input.ts
import { z } from 'zod';

export const installAgentInputSchema = z.object({
    source_dir: z
        .string()
        .optional()
        .describe(
            '可选。相对项目根目录的 agent 定义源目录；默认使用项目根目录下的 `agent-system`。' +
            '传入时请使用相对路径。',
        ),
});

export type InstallAgentInput = z.infer<typeof installAgentInputSchema>;

export interface InstallAgentOutput {
    installed: boolean;
    canceled: boolean;
    id: string;
    name: string;
    sourceDir: string;
}
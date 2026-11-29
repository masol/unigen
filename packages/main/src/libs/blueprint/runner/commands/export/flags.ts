import { CommandInfo } from '$types/blueprint/context.js';
import type { ExportFlags } from './types.js';

/**
 * 解析导出命令标志位。
 *
 * 新语义（与旧版相反）：
 * - 默认**全部关闭**，即不导出任何 prjdb 内容；
 * - 显式 --entry / --res / --cap / --metag 才导出对应内容。
 */
export function parseFlags(cmd: CommandInfo): ExportFlags {
    const args = cmd.args ?? {};
    return {
        entry: Boolean(args['entry']),
        res: Boolean(args['res']),
        cap: Boolean(args['cap']),
        metag: Boolean(args['metag']),
    };
}
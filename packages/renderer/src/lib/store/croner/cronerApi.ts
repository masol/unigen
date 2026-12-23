// packages/renderer/src/lib/store/croner/cronerApi.ts
//
// 定时任务客户端 RPC 的薄封装。
//
// 职责：
//   - 收口所有 `safeApi().croner.*` 调用，让 store 与 UI 不直接触碰协议细节；
//   - 附属提供 `pickProjectDirectory`：定时任务的「选择项目…」需要一个系统目录
//     选择对话框 —— 与 channels 的 `openProjectDirectory` 同语义，复用
//     `system.selectDirectory`。（后续若出现更多调用方，可再抽到共享层。）

import { safeApi } from '$lib/utils/api';
import type { CronerEntry, CronerEntryInput } from '@app/main/types';

/**
 * 拉取全部定时任务条目。
 *
 * 服务端返回浅拷贝数组；此处不做二次拷贝 —— 调用方（cronerStore）会把它
 * 当作不可变值处理（不直接 mutate）。
 */
export async function listCronerEntries(): Promise<CronerEntry[]> {
    return await safeApi().croner.list();
}

/**
 * 新建条目；返回服务端生成 id 的完整条目。
 *
 * 校验失败（结构化 pattern 非法、有效期矛盾等）时异常直接上抛；
 * 由调用方（cronerStore / CronerEditDialog）转为 toast / 表单错误。
 */
export async function createCronerEntry(
    input: CronerEntryInput,
): Promise<CronerEntry> {
    return await safeApi().croner.create(input);
}

/**
 * 整体替换已有条目；条目不存在返回 null。
 *
 * 语义为**整体替换**（与 `cfg.ts` 的 set 一致）——调用方必须先 `get()` / 从
 * 本地条目合并，保证传入完整对象。
 */
export async function updateCronerEntry(
    entry: CronerEntry,
): Promise<CronerEntry | null> {
    return await safeApi().croner.update(entry);
}

/**
 * 按 id 删除条目；不存在返回 false（幂等）。
 */
export async function removeCronerEntry(id: string): Promise<boolean> {
    return await safeApi().croner.remove(id);
}

/**
 * 打开系统「选择目录」对话框，返回所选目录的绝对路径；用户取消返回 null。
 *
 * 与 channels 的 `openProjectDirectory` 完全同语义（都是「选项目目录」）。
 * 之所以先在定时任务侧独立出来，是为了让 channelsApi 的职责保持单一；
 * 后续若有第三个调用方，再考虑上提到 `$lib/utils/api` 共享层。
 */
export async function pickProjectDirectory(): Promise<string | null> {
    const pick = await safeApi().system.selectDirectory({
        title: '选择项目目录',
        defaultPath: '::task_dir',
    });
    return pick?.path ?? null;
}
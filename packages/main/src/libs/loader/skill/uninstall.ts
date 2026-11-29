// packages/main/src/libs/loader/skill/uninstall.ts
import { openGlobalSearch } from "$libs/searchsrv/index.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { globalSkillDir } from "$libs/utils/sys/dir.js";
import Logger from "electron-log/main.js";
import { pathExists, remove } from "fs-extra";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * 卸载 Skill：删除磁盘目录 + 从检索库移除。
 *
 * 只允许删除 globalSkillDir() 下的 skill，避免误删 res 目录等只读资源。
 *
 * 删除顺序：先磁盘，后检索库。
 * - 磁盘删除失败会直接抛出，检索库保持不变（可重试）；
 * - 磁盘目录不存在（历史残留 / 已手工删除）时 remove 静默成功，
 *   随后仍会清理检索库记录，符合「清理残留」语义。
 *
 * 关键定位：若检索库 row.path 与磁盘真实目录不一致，remove 会
 * 静默成功但真实目录残留。下方 debug 日志会打印 root / row.path /
 * target / rel / exists，用于快速确认路径漂移。
 */
export async function uninstallSkill(id: string): Promise<void> {
    const trimmed = id.trim();
    if (!trimmed) {
        throwUnprocessable("Skill id 不能为空");
    }

    const db = await openGlobalSearch();
    if (!db.opened) {
        throwUnprocessable("全局检索库未就绪，无法删除 Skill");
    }

    const row = await db.skill.getById(trimmed);
    if (!row) {
        throwUnprocessable(`Skill 不存在: ${trimmed}`);
    }

    const root = resolve(globalSkillDir());
    const target = resolve(row.path);
    const rel = relative(root, target);

    const rootExists = await pathExists(root);
    const targetExists = await pathExists(target);

    Logger.debug(
        `[Skill] 卸载定位: id=${JSON.stringify(trimmed)}, ` +
        `root=${JSON.stringify(root)}(exists=${rootExists}), ` +
        `rowPath=${JSON.stringify(row.path)}, ` +
        `target=${JSON.stringify(target)}(exists=${targetExists}), ` +
        `rel=${JSON.stringify(rel)}`,
    );

    if (
        !rel ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel)
    ) {
        throwUnprocessable(
            `不允许删除非用户安装目录的 Skill: ${row.path}`,
        );
    }

    try {
        await remove(target);
        Logger.debug(`[Skill] 磁盘目录已删除: ${target}`);
    } catch (error) {
        Logger.error(`[Skill] 删除磁盘目录失败: ${target}`, error);
        throw error;
    }

    await db.skill.deleteSkill(trimmed);
    Logger.debug(`[Skill] 检索库记录已删除: ${trimmed}`);
}
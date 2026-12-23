// packages/main/src/api/common/corner.ts
import { appLife } from '$libs/utils/tapable/applife.js';
import {
    cronerEntryInputSchema,
    cronerEntrySchema,
} from '$types/shared/api/croner.js';
import { os } from '@orpc/server';
import { z } from 'zod';

/**
 * Croner 配置的 CRUD 入口（仅"设置"，不"执行"）。
 *
 * 边界约定：
 *   - **不暴露** `start` / `stop`：全局调度启停由启动编排方
 *     （`UnigenModule`）负责，客户端无权触发；
 *   - 所有入参 / 出参均为**结构化** `CronerEntry`；
 *     客户端**不接触** cron 字符串（`CronerCronPattern` 才是暴露给客户端的形态）；
 *   - 服务通过 `appLife.croner` 访问（依赖注入位），而非直接 import 实现类，
 *     与 `cfg.ts` 中 `configService()` / `secondConfig()` / `tokenStore()` 等风格一致；
 *   - 真正发起触发（`sendmessage`）由服务端在 `CronerManager#triggerEntry` 完成，
 *     客户端拿到的只是配置。
 */

/**
 * 列出全部 croner 条目（浅拷贝，防止调用方误改内部状态）。
 */
const list = os
    .output(z.array(cronerEntrySchema))
    .handler(async () => {
        return appLife.croner.list();
    });

/**
 * 按 id 获取单个 croner 条目；不存在返回 null。
 */
const get = os
    .input(z.string())
    .output(cronerEntrySchema.nullable())
    .handler(async ({ input }) => {
        return appLife.croner.get(input);
    });

/**
 * 新建 croner 条目；返回服务端生成 id 的完整条目。
 *
 * 客户端**不传 id**（`cronerEntryInputSchema` 已省略它）；
 * 校验失败（结构化 pattern 非法、有效期矛盾等）时异常直接上抛。
 */
const create = os
    .input(cronerEntryInputSchema)
    .output(cronerEntrySchema)
    .handler(async ({ input }) => {
        return appLife.croner.create(input);
    });

/**
 * 按 id 整体替换已有条目；条目不存在返回 null。
 *
 * 语义为**整体替换**（与 `cfg.ts` 的 set 一致）；
 * 若只想修改部分字段，请先 `get()` 再合并，然后整体 `update()`。
 */
const update = os
    .input(cronerEntrySchema)
    .output(cronerEntrySchema.nullable())
    .handler(async ({ input }) => {
        return appLife.croner.update(input);
    });

/**
 * 按 id 删除条目；不存在返回 false（幂等）。
 */
const remove = os
    .input(z.string())
    .output(z.boolean())
    .handler(async ({ input }) => {
        return appLife.croner.remove(input);
    });

export default {
    list,
    get,
    create,
    update,
    remove,
};
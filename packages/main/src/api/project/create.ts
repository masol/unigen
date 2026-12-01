
import { projectManager } from '$libs/project/manager.js';
import { WindowService } from '$libs/utils/window.js';
import { ORPCError, os } from "@orpc/server";
import { app, BrowserWindow, dialog } from 'electron';
import { z } from 'zod';
import { RpcContext } from '../type.js';
// import { configService } from '$libs/store/index.js';
import { PrjDB } from '$libs/project/controllers/drizzle/index.js';
import type { IProjectContext } from '$libs/project/type.js';
import { throwUnprocessable, UNIGEN_ERROR_DEFS } from '$libs/utils/err.js';
import { GetListResponseSchema, QueryParamsSchema } from '$types/shared/api/list.js';
import { projectActivityDataSchema } from '$types/shared/template/project.js';
import { COMMON_ORPC_ERROR_DEFS } from "@orpc/client";
// import { PrjCreator } from '$libs/project/helper/create.js';

function bringWindowToTop(prj: IProjectContext): never {
    // if (prj.wid !== ctx.project.wid) {
    const window = BrowserWindow.fromId(prj.wid)
    if (window) {
        const wasAlwaysOnTop = window.isAlwaysOnTop();
        const bringToFront = () => {
            window.show();           // 隐藏状态也能显示
            window.maximize();
            window.setAlwaysOnTop(true);
            window.moveTop();
            window.focus();

            window.once('focus', () => {
                window.setAlwaysOnTop(wasAlwaysOnTop);

                if (process.platform === 'darwin') {
                    app.dock?.show();        // 确保 Dock 图标可见（使用可选链）
                    app.focus({ steal: true }); // 强制应用获取焦点（Electron 9.0+）
                }
            });
        };

        if (window.isMinimized()) {
            window.once('restore', bringToFront);
            window.restore();
        } else {
            bringToFront();
        }
    }
    throw new ORPCError(COMMON_ORPC_ERROR_DEFS.TOO_MANY_REQUESTS.message, {
        status: COMMON_ORPC_ERROR_DEFS.TOO_MANY_REQUESTS.status,
        message: `项目${prj.path}已打开。`
    })
}

const open = os
    .input(z.string().optional())
    .output(projectActivityDataSchema)
    .handler(async ({ input, context }) => {
        let pathName = input;
        if (!pathName) {
            const { canceled, filePaths } = await WindowService.instance.withModalWindow(context, (parent) => {
                return dialog.showOpenDialog(parent, {
                    title: "打开项目",
                    message: "打开合法的Unigen项目。",
                    properties: ['openDirectory'],
                });
            })
            if (canceled || filePaths.length === 0) {
                throw new ORPCError(UNIGEN_ERROR_DEFS.USER_CANCEL.message, {
                    status: UNIGEN_ERROR_DEFS.USER_CANCEL.status,
                    message: "用户取消"
                })
            }
            pathName = filePaths[0];
        }

        const ctx = context as RpcContext;
        const prj = projectManager.getByPath(pathName);
        if (prj && prj.wid >= 0) {
            bringWindowToTop(prj)
        }
        return await ctx.project.open(pathName);
    })


const loadUI = os
    .output(projectActivityDataSchema)
    .handler(async ({ context }) => {

        const ctx = context as RpcContext;
        const prj = projectManager.getByPath(ctx.project.path);
        if (prj && prj.wid >= 0) {
            return await prj.loadUI();
        }
        throwUnprocessable("无法定位任务对象。")
    })

const create = os
    .input(
        z.object({
            path: z.string().optional(),
            force: z.boolean().optional(),
            type: z.string()
        })
    )
    .output(projectActivityDataSchema)
    .handler(async ({ input, context }) => {
        let pathName = input.path;
        if (!pathName) {
            const { canceled, filePaths } = await WindowService.instance.withModalWindow(context, (parent) => {
                return dialog.showOpenDialog(parent, {
                    title: "新建任务",
                    message: "新建合法的Unigen任务。",
                    properties: ['openDirectory', 'createDirectory'],
                });
            })
            if (canceled || filePaths.length === 0) {
                throw new ORPCError(UNIGEN_ERROR_DEFS.USER_CANCEL.message, {
                    status: UNIGEN_ERROR_DEFS.USER_CANCEL.status,
                    message: "用户取消"
                })
            }
            pathName = filePaths[0];
        }

        const ctx = context as RpcContext;
        const prj = projectManager.getByPath(pathName);
        if (prj && prj.wid >= 0) {
            bringWindowToTop(prj)
        }
        return await ctx.project.create(pathName, input.type, input.force);
    })


const info = os
    .input(z.string().optional())
    .output(z.string())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        let result = "";
        switch (input) {
            case 'path':
                result = ctx.project.path;
                break;
        }
        return result;
    });

const close = os
    .output(z.boolean())
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        await ctx.project.close();
        return true;
    });

// 下面是kv store操作函数。
const get = os
    .input(z.string())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).get(input);
    });

const addSubscribe = os
    .input(z.string())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).addSub(input);
    });


const rmSubscribe = os
    .input(z.string())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).rmSub(input);
    });


const clearSubscribe = os
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).clearSubs();
    });

const getWithTime = os
    .input(z.string())
    .output(z.object({ value: z.any(), updatedAt: z.string().nullable() }).nullable())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).getWithTime(input);
    });

const set = os
    .input(z.object({
        key: z.string(),
        value: z.any()
    }))
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        PrjDB.ensure(ctx.project).set(input.key, input.value);
        return true;
    });



const rm = os
    .input(z.string())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).remove(input);
    });

const rmCapa = os
    .input(z.string())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).rmCapaById(input);
    });

const rmMetag = os
    .input(z.string().or(z.array(z.string())))
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).rmMetag(input);
    });

const list = os
    .input(QueryParamsSchema)
    .output(GetListResponseSchema)
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        return PrjDB.ensure(ctx.project).list(input);
    });

export default {
    open,
    create,
    loadUI,
    info,
    get,
    addSubscribe,
    rmSubscribe,
    clearSubscribe,
    getWithTime,
    set,
    rm,
    rmMetag,
    rmCapa,
    close,
    list, // 列出蓝图相关表的key,updatedat,on...
}
import { PrjDB } from "$libs/project/controllers/drizzle/index.js";
import { ProjectDbKeys } from "$libs/utils/db/dbkeys.js";
import { throwUnprocessable } from "$libs/utils/err.js";
import { bringWindowToFront } from "$libs/utils/window.js";
import { chatMessageSchema, chatSessionSchema, listMessagesParamsSchema, listSessionsParamsSchema, newChatMessageSchema } from "$types/shared/api/chat.js";
import { os } from "@orpc/server";
import { BrowserWindow, Notification } from 'electron';
import Logger from "electron-log/main.js";
import pTimeout from 'p-timeout';
import pingmeup from 'pingmeup';
import { z } from 'zod';
import { RpcContext } from '../type.js';

// 任务参考图相关： @todo: 这属于video专有，应该使用tapable(hookable)将其改为插件实现！

// ---------------------------------------------------------------------------
// 通知路径选择
//
// pingmeup 的 host window 在 Wayland / WSLg（无 compositor）下无法可靠工作：
// README「Platform support」只说 "attempt the overlay anyway"，实测在 WSLg 下
// 会触发 X connection error，进而带走主进程。即使 fallbackToNative: true，
// pingmeup 内部在 Wayland 上仍会触碰窗口相关逻辑，风险无法消除。
//
// 因此**在调用层直接决策**：
//   - Wayland / 无 compositor → Electron 原生 Notification（走 D-Bus，整 body 可点）
//   - 其它环境               → pingmeup toast（动画/主题/点击自动消失）
// 这样 Wayland 下完全不会实例化 pingmeup host window，X 连接问题不可能被它触发。
//
// 判断采用两级：
//   1) 环境变量硬判（XDG_SESSION_TYPE / WAYLAND_DISPLAY）——不依赖 pingmeup 探测
//   2) pingmeup.platformInfo()——覆盖 X11 无 compositor 等无法用环变数判断的场景
// 任一命中即走原生；探测抛错也保守走原生（宁可少一层动画，不要崩主进程）。
// ---------------------------------------------------------------------------
function shouldUseNativeNotification(): boolean {
    if (process.platform !== 'linux') return false;

    // 硬判断 1：Wayland 会话
    if (process.env.XDG_SESSION_TYPE === 'wayland') return true;
    if (process.env.WAYLAND_DISPLAY) return true;

    // 硬判断 2：pingmeup 自身探测（覆盖 X11 无 compositor）
    try {
        const info = pingmeup.platformInfo();
        if (info.wayland === true) return true;
        if (info.transparency === false) return true;
    } catch {
        // 探测失败时保守走原生，避免"探测崩 → 通知路径崩 → 主进程崩"的连锁
        return true;
    }

    return false;
}

const listSessions = os
    .input(listSessionsParamsSchema.optional())
    .output(z.object({
        active: z.string(),
        sesses: z.array(chatSessionSchema)
    }))
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        const oldActive = prjdb.get<string>(ProjectDbKeys.sessionId);
        const sesses = prjdb.listSessions({
            pageSize: 5000,
            orderBy: "createdAt",
            ...input
        });
        let active: string;
        if (sesses.length > 0) {
            active = oldActive ? oldActive : sesses[0].id;
        } else {
            active = prjdb.createSession()
            const sess = prjdb.getSession(active);
            if (!sess) {
                throwUnprocessable("无法创建session")
            }
            sesses.push(sess);
        }
        if (active !== oldActive)
            prjdb.set(ProjectDbKeys.sessionId, active);
        return {
            active,
            sesses,
        }
    });

const deleteSession = os
    .input(z.string())
    .output(z.void())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        prjdb.deleteSession(input);
    });

const createSession = os
    .input(z.void())
    .output(chatSessionSchema)
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        const active = prjdb.createSession()
        const sess = prjdb.getSession(active);
        if (!sess) {
            throwUnprocessable("无法创建session")
        }
        prjdb.set(ProjectDbKeys.sessionId, active);
        return sess;
    });

const updateSessionExtra = os
    .input(z.object({
        id: z.string(),
        extra: z.object().catchall(z.unknown()).optional()
    }))
    .output(z.boolean())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        prjdb.updateSessionExtra(input.id, input.extra)
        return true;
    });

const updateSessTitle = os
    .input(z.object({
        id: z.string(),
        title: z.string(),
        // 是否用户手动改名。
        //   - true : 直接落库，并把 titleManual 置 true，此后自动改题不再覆盖；
        //   - false/缺省（自动改题）：服务端在用户已手动改名时静默跳过。
        // 标题自动生成的唯一真源在客户端（见 session.store.svelte.ts 的 autoTitle），
        // 服务端不再自行截断用户输入生成标题；本 RPC 是客户端回写的唯一通道，
        // 因此必须把 PrjDB.updateSessionTitle 的第三个参数暴露出来。
        manual: z.boolean().optional()
    }))
    .output(z.void())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        prjdb.updateSessionTitle(input.id, input.title, input.manual ?? false);
    });

const listMessage = os
    .input(listMessagesParamsSchema)
    .output(z.array(chatMessageSchema))
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        const result = prjdb.listMessages(input);
        return result;
    });

const deleteMessage = os
    .input(z.string())
    .output(z.void())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        prjdb.deleteMessage(input);
    });

const deleteMessagesAfter = os
    .input(z.object({
        sid: z.string(),
        fromTs: z.number()
    }))
    .output(z.void())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        if (input.fromTs == 0) {
            prjdb.clearMessages(input.sid)
        } else {
            prjdb.deleteMessagesAfter(input.sid, input.fromTs);
        }
    });

const newMessage = os
    .input(newChatMessageSchema)
    .output(z.string())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        const result = prjdb.saveMessage(input);
        return result;
    });

const pinSession = os
    .input(z.object({
        id: z.string(),
        pin: z.boolean()
    }))
    .output(z.void())
    .handler(async ({ input, context }) => {
        const ctx = context as RpcContext;
        const prjdb = PrjDB.ensure(ctx.project);
        const result = prjdb.updateSessionPinned(input.id, input.pin);
        return result;
    });

const getReqModels = os
    .input(z.void())
    .output(z.array(z.string()))
    .handler(async ({ context }) => {
        const ctx = context as RpcContext;
        return ctx.project.agent?.getReqModels() ?? []
    });

/**
 * 任务结束通知。
 *
 * 双路径：
 *   - **Wayland / 无 compositor** → Electron 原生 Notification：
 *     走 D-Bus，整 body 可点，最稳；不触碰 pingmeup 的 host window。
 *   - **其它环境**（Windows / macOS / X11 有 compositor） → pingmeup toast：
 *     动画、主题跟随、点击后自动消失。不用 actions 变体——避免 host window 的
 *     额外复杂度，语义改成"整卡片点击 = 立即查看"，与原生路径一致。
 *
 * pingmeup 路径若抛错（peer 版本/安装异常等），立即降级到原生 Notification，
 * 保证"任务结束"这个信息不丢。
 *
 * 返回值语义：
 *   - `true`  —— 用户点击了通知（窗口聚焦动作会在此之后异步执行）
 *   - `false` —— 没有可通知的窗口 / 当前已是聚焦的激活 session /
 *                用户未点击（通知超时或被关闭）/ 通知发送失败
 *
 * 注意：此 handler 会最长等待一个通知周期（约 8.5s）后才返回 `false`，
 * 调用方需要把它当作"用户响应"来 await，而不是"通知已发出"。
 */
const notify_user = os
    .input(z.object({
        // sid: z.string().optional(),
        msg: z.string(),
        // current: z.boolean(), // 指示 sid 是否是当前激活 session。如果是且聚焦，则不通知用户。
        duration: z.number().min(1000).default(8000).optional(), // 通知持续时间。
        title: z.string().optional(),
    }))
    .output(z.boolean())
    .handler(async ({ input, context }): Promise<boolean> => {
        const ctx = context as RpcContext;
        const window = BrowserWindow.fromId(ctx.project.wid);
        if (!window || window.isDestroyed()) {
            // 极端时序：主窗口已关、任务结束回调才到。没有可聚焦的目标，跳过通知。
            Logger.debug('[chat:onEnd] 项目窗口不存在/已销毁，跳过通知');
            return false;
        }

        // if (input.current && window.isFocused()) {
        if (window.isFocused()) {
            // Logger.debug('current && focused!!');
            return false;
        }

        const title = input.title || `项目${ctx.project.path}`;
        const body = input.msg || '...';

        // toast 默认 8s；原生通知的兜底窗口略长一点，避免点击落在边界外。
        const TOAST_DURATION_MS = input.duration || 8000;
        const TIMEOUT_MS = TOAST_DURATION_MS + 500;

        // 构造一个「用户响应」Promise：
        //   click  → resolve(true)  （先异步聚焦窗口，再落定）
        //   close  → resolve(false) （用户主动关掉通知）
        // 超时兜底交给 pTimeout，无需手写 timer / settled。
        const waitForUser = new Promise<boolean>((resolve) => {
            let resolved = false;
            const settle = (value: boolean) => {
                if (resolved) return;
                resolved = true;
                resolve(value);
            };

            // 防抖：双击 / 系统重复 click 只聚焦一次，避免窗口抖动。
            let focused = false;
            const onUserClick = () => {
                if (!focused) {
                    focused = true;
                    bringWindowToFront(window).catch((err) => {
                        // 通知弹出后用户可能通过其它途径关闭了主窗口——bring 无意义。
                        Logger.warn('[chat:onEnd] 聚焦项目窗口失败（窗口可能已关闭）:', err);
                    });
                }
                settle(true);
            };

            // ----------------------------------------------------------
            // 路径 A：原生 Notification
            // ----------------------------------------------------------
            const sendViaNative = (): void => {
                try {
                    const notification = new Notification({ title, body });
                    // 原生通知的整个 body 就是可点击的（D-Bus / GNOME / KDE 均如此），
                    // 无需 actions 按钮。
                    notification.on('click', onUserClick);
                    // 用户主动关闭 / 系统清理通知 → 未点击。
                    notification.on('close', () => settle(false));
                    notification.show();
                    Logger.debug('[chat:onEnd] 已通过原生 Notification 发送');
                } catch (err) {
                    Logger.error('[chat:onEnd] 原生 Notification 发送失败:', err);
                    settle(false);
                }
            };

            if (shouldUseNativeNotification()) {
                sendViaNative();
                return;
            }

            // ----------------------------------------------------------
            // 路径 B：pingmeup toast
            // ----------------------------------------------------------
            let notifyId: string | undefined;
            try {
                notifyId = pingmeup.notify({
                    title,
                    body,
                    variant: 'toast',
                    type: 'success',
                    duration: TOAST_DURATION_MS,
                    onClick: () => {
                        // 先落定结果，再 dismiss，避免 dismiss 触发关闭事件竞争。
                        onUserClick();
                        if (notifyId) {
                            try {
                                pingmeup.dismiss(notifyId);
                            } catch {
                                // dismiss 幂等，失败无害。
                            }
                        }
                    },
                });
            } catch (err) {
                Logger.error('[chat:onEnd] pingmeup 通知失败，降级为原生 Notification:', err);
                // 保底：pingmeup 不可用时退回原生，通知不丢。
                sendViaNative();
            }
        });

        // 超时兜底：保证 RPC 不悬挂，超时视为「未点击」。
        // 注：超时后若用户仍点击通知，onClick 依然会异步聚焦窗口，只是结果已固化为 false。
        return pTimeout(waitForUser, {
            milliseconds: TIMEOUT_MS,
            fallback: () => false,
        });
    });

export default {
    listSessions,
    deleteSession,
    createSession,
    updateSessionExtra,
    pinSession,
    updateSessTitle,
    listMessage,
    deleteMessage,
    deleteMessagesAfter,
    newMessage,
    getReqModels,
    notify_user,
}
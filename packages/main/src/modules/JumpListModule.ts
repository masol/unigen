import { BrowserWindow, JumpListCategory, JumpListItem } from 'electron';
import Logger from 'electron-log/main';
import type { AppModule } from '../AppModule.js';
import type { ModuleContext } from '../types/ModuleContext.js';
import { FOCUS_WINDOW_ARG_PREFIX } from './WindowManager.js';

/** 窗口标题在 JumpList 中显示的最大长度（按 code point 计数）。 */
const MAX_TITLE_LENGTH = 40;

const DEFAULT_APP_TITLE = 'Unigen';

/** Splash / agent 等内部窗口不进 JumpList。 */
function isInternalWindow(win: BrowserWindow): boolean {
    if (win.isDestroyed()) return true;
    const flags = win as unknown as Record<string, unknown>;
    if (flags.__isSplashScreen) return true;
    if (flags.__isAgentWindow) return true;
    return false;
}

function truncateTitle(title: string): string {
    // 用 Array.from 避免在 emoji / 代理对上把字符切坏。
    const chars = Array.from(title);
    if (chars.length <= MAX_TITLE_LENGTH) return title;
    return `${chars.slice(0, MAX_TITLE_LENGTH - 1).join('')}…`;
}

function getFallbackTitle(appName: string): string {
    return appName || DEFAULT_APP_TITLE;
}

function getInitialTitle(win: BrowserWindow, appName: string): string {
    // 仅在窗口首次接入时读取一次 getTitle()，作为初始缓存值。
    return win.getTitle() || getFallbackTitle(appName);
}

function normalizePageTitle(title: string, appName: string): string {
    // page-title-updated 的 title 为空时回退到 app 名，避免空项。
    return title.trim().length > 0 ? title : getFallbackTitle(appName);
}

function createWindowTaskItem(
    win: BrowserWindow,
    title: string,
): JumpListItem {
    return {
        type: 'task',
        title: truncateTitle(title),
        description: title,
        program: process.execPath,
        args: `${FOCUS_WINDOW_ARG_PREFIX}${win.id}`,
        iconPath: process.execPath,
        iconIndex: 0,
    };
}

/**
 * Windows 任务栏 JumpList（右键菜单）集成。
 *
 * 与 VSCode 类似，但本模块只负责“窗口切换”项：
 *   ──────────────
 *   窗口 A - 编辑中
 *   窗口 B
 *   ...
 *   ──────────────
 *
 * 实现机制：
 *   1. 依赖 SingleInstanceApp 提供的单实例锁；
 *   2. 点击任务时 Windows 会用 `program + args` 启动新进程；新进程
 *      因单实例锁秒退，主进程收到 `second-instance` 事件拿到完整
 *      commandLine（包含 Electron 的 argv，我们追加的 arg 在末尾）；
 *   3. “切换到窗口”项携带 `--focus-window=<BrowserWindow.id>`，
 *      WindowManager 的 second-instance 处理据此聚焦目标窗口；
 *   4. 找不到目标窗口（JumpList 是旧任务、窗口已关闭）时降级为
 *      “新建窗口”，避免用户点击后无响应。
 *
 * 只在 Windows 上生效，其它平台 no-op。
 *
 * 备注：如果在打包版本上 JumpList 不出现，通常是 Windows
 * 的 AppUserModelId 未正确绑定到 .lnk；electron-builder 默认会处理，
 * 若为自定义 appId 可再显式调用 app.setAppUserModelId(...)。
 */
class JumpListModule implements AppModule {
    async enable({ app }: ModuleContext): Promise<void> {
        if (process.platform !== 'win32') {
            return;
        }

        await app.whenReady();

        const appName = app.getName() || DEFAULT_APP_TITLE;

        // 唯一真相源：windowId -> 当前 JumpList 使用的窗口标题。
        const windowTitles = new Map<number, string>();

        // 防止同一窗口重复注册监听。
        const attachedWindows = new WeakSet<BrowserWindow>();

        function attachWindow(win: BrowserWindow): void {
            if (win.isDestroyed() || attachedWindows.has(win)) {
                return;
            }

            attachedWindows.add(win);

            const windowId = win.id;
            windowTitles.set(windowId, getInitialTitle(win, appName));

            win.on('page-title-updated', (_event, title) => {
                updateWindowTitle(win, title);
            });

            win.on('closed', () => {
                removeWindow(win, windowId);
            });
        }

        function updateWindowTitle(win: BrowserWindow, title: string): void {
            if (win.isDestroyed()) {
                return;
            }

            windowTitles.set(win.id, normalizePageTitle(title, appName));
            rebuildJumpList();
        }

        function removeWindow(win: BrowserWindow, windowId: number): void {
            windowTitles.delete(windowId);
            attachedWindows.delete(win);
            rebuildJumpList();
        }

        function rebuildJumpList(): void {
            try {
                // 兜底：确保所有现有窗口都已接入监听，避免错过早期窗口。
                for (const win of BrowserWindow.getAllWindows()) {
                    attachWindow(win);
                }

                const windows = BrowserWindow.getAllWindows().filter(
                    (win) => !isInternalWindow(win),
                );

                const items: JumpListItem[] = [];

                for (const win of windows) {
                    const title =
                        windowTitles.get(win.id) ??
                        getInitialTitle(win, appName);

                    // 正常路径下 attachWindow 已写入；这里兜底保持唯一真相源完整。
                    if (!windowTitles.has(win.id)) {
                        windowTitles.set(win.id, title);
                    }

                    items.push(createWindowTaskItem(win, title));
                }

                // 只保留窗口切换项，最后加一个分隔符。
                if (items.length > 0) {
                    items.push({ type: 'separator' });
                }

                // setJumpList 是全量替换语义。
                // 没有可见窗口时提交空数组，避免生成只有分隔符的无效任务组。
                const categories: JumpListCategory[] =
                    items.length > 0
                        ? [
                            {
                                type: 'tasks',
                                name: 'Tasks',
                                items,
                            },
                        ]
                        : [];

                app.setJumpList(categories);
            } catch (err) {
                // JumpList 是“增强体验”，不是核心功能；失败只 warn，不打断启动。
                Logger.warn('[JumpList] 更新 JumpList 失败:', err);
            }
        }

        rebuildJumpList();

        app.on('browser-window-created', (_, win) => {
            attachWindow(win);
            rebuildJumpList();
        });
    }
}

export function jumpListModule(
    ...args: ConstructorParameters<typeof JumpListModule>
) {
    return new JumpListModule(...args);
}
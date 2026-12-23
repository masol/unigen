import { WindowService } from '$libs/utils/window.js';
import { BrowserWindow } from 'electron';
import Logger from 'electron-log/main';
import type { AppModule } from '../AppModule.js';
import type { AppInitConfig } from '../types/AppInitConfig.js';
import { ModuleContext } from '../types/ModuleContext.js';

export const FOCUS_WINDOW_ARG_PREFIX = '--focus-window=';

class WindowManager implements AppModule {

  constructor({ initConfig, openDevTools = false }: { initConfig: AppInitConfig, openDevTools?: boolean }) {
    WindowService.init({ initConfig, openDevTools });
  }

  async enable({ app }: ModuleContext): Promise<void> {
    await app.whenReady();
    // 首次启动：只"创建"，不强制 show —— 主窗口的首帧 + renderer reveala
    // 由 WindowService 内部的 reveal 闸门驱动；这样避免了「首帧前 show」的白屏。
    await WindowService.instance.restoreOrCreateWindow(false);

    app.on('second-instance', async (_event, commandLine) => {
      // JumpList 的"切换到窗口"项会以 `--focus-window=<BrowserWindow.id>`
      // 启动新进程；新进程因单实例锁而秒退，主进程在此处收到参数。
      const focusArg = commandLine.find(
        (arg) => typeof arg === 'string' && arg.startsWith(FOCUS_WINDOW_ARG_PREFIX),
      );

      if (focusArg) {
        const windowIdStr = focusArg.slice(FOCUS_WINDOW_ARG_PREFIX.length);
        const windowId = Number(windowIdStr);
        if (Number.isFinite(windowId)) {
          const target = BrowserWindow.fromId(windowId);
          if (target && !target.isDestroyed()) {
            WindowService.instance.showWindow(target);
            return;
          }
          // 目标窗口已经关闭（例如旧 JumpList 任务）：降级为新建窗口，
          // 避免用户"点了没反应"。
          Logger.info(
            `[Window] second-instance: window ${windowId} no longer exists; fallback to create`,
          );
        }
      }

      // 用户双击图标再启动（或 JumpList 的"新建窗口"）：显式创建一个新窗口
      // 并立即展示（ready-to-show 会被自动等待）。
      const win = await WindowService.instance.createWindow();
      WindowService.instance.showWindow(win);
    });

    app.on('activate', () => WindowService.instance.restoreOrCreateWindow(true));
  }
}

export function createWindowManagerModule(...args: ConstructorParameters<typeof WindowManager>) {
  return new WindowManager(...args);
}
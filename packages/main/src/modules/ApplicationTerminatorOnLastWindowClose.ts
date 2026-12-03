import { BrowserWindow } from 'electron';
import { AppModule } from '../AppModule.js';
import { ModuleContext } from '../types/ModuleContext.js';

/**
 * 判断某个窗口是否对"用户有意义"。
 *
 * 需要排除的非用户窗口有两类：
 *   1) SplashScreen——由 SplashScreenModule 通过 `__isSplashScreen` 标记，
 *      创建时即可识别，无需等待加载；
 *   2) pingmeup 的 host window——承载通知堆叠的透明无框 overlay。
 *      pingmeup 为了不误杀 tray-only app，会在应用自身无窗口时**隐藏**（而非销毁）
 *      host window；隐藏在 BrowserWindow.getAllWindows() 里依然"存在"。
 *      若用 getAllWindows() 统计"用户窗口归零"，一旦发过任意一条通知，
 *      应用就再也不会自动退出。
 *
 * 之所以不用视觉特征（transparent / frame:false / skipTaskbar / alwaysOnTop）
 * 识别 pingmeup host window：splash 同样满足这些条件，二者无法靠外观区分。
 * 也不使用 `webContents.getLastWebPreferences()`——该方法运行时可访问，
 * 但不在 WebContents 的公共类型定义中，属于会被 tsc 报错的脆弱点。
 *
 * 最终采用的识别方式：**webContents.getURL() 同时匹配 pingmeup 路径段与 host.html**。
 *   - URL 形如 `file:///path/node_modules/pingmeup/renderer/host.html`
 *     或 `file:///app.asar/node_modules/pingmeup/renderer/host.html`；
 *   - `[\\/]` 兼容 Windows / Linux / macOS / asar 路径分隔符；
 *   - 双条件（pingmeup 路径标记 + host.html）极大降低误伤用户业务窗口的概率；
 *   - 只在 pingmeup host window 首次加载完成（或失败）后触发一次，
 *     属于收敛的一次性识别，无时序竞态。
 */
const PINGMEUP_PATH_RE = /(?:^|[\\/])pingmeup[\\/]/i;
const PINGMEUP_HOST_FILE_RE = /host\.html?(?:[?#]|$)/i;

function isSplashScreen(win: BrowserWindow): boolean {
  return Boolean((win as unknown as Record<string, unknown>).__isSplashScreen);
}

function looksLikePingMeUpHostWindow(win: BrowserWindow): boolean {
  try {
    const url = win.webContents.getURL();
    if (!url) return false;
    return PINGMEUP_PATH_RE.test(url) && PINGMEUP_HOST_FILE_RE.test(url);
  } catch {
    // 窗口销毁瞬间 WebContents 可能短暂失效；
    // 读不到就保守视为用户窗口——后果是"多算一个用户窗口"（应用多存活一会儿），
    // 而漏算会导致有业务窗口时被误退出，代价高得多。
    return false;
  }
}

/**
 * 最后一个用户窗口关闭时退出应用。
 *
 * 设计原则：
 *   - **唯一真相源是应用自己维护的 `#userWindows`**，不再读
 *     `BrowserWindow.getAllWindows()`——后者会把 pingmeup / splash 也算进来。
 *   - 窗口创建时默认计入用户窗口；加载完成（或加载失败）后如确认是 pingmeup，
 *     从集合中移除并重新评估退出条件。
 *   - splash 在 `browser-window-created` 时即可识别并直接跳过，不进入集合。
 *   - `closed` 处理仅在"该窗口确实计入集合"时触发退出检查，保证 pingmeup / splash
 *     关闭时不会重复评估。
 */
class ApplicationTerminatorOnLastWindowClose implements AppModule {
  readonly #userWindows = new Set<BrowserWindow>();

  enable({ app }: ModuleContext): void {
    const quitIfNoUserWindows = () => {
      if (this.#userWindows.size === 0) {
        app.quit();
      }
    };

    /**
     * 在 host window 加载完成（或失败）后复核一次：
     *   - 若确认是 pingmeup，从 `#userWindows` 移除；
     *   - 若之前的移除导致用户窗口归零，则立即退出。
     *
     * 这条路径覆盖"主窗口先关、pingmeup host window 稍后才加载完"的时序竞态：
     * 应用不会因为 host window 的加载延迟而卡在"有窗口"状态。
     */
    const classifyAfterLoad = (win: BrowserWindow) => {
      if (win.isDestroyed()) return;
      if (!looksLikePingMeUpHostWindow(win)) return;
      if (this.#userWindows.delete(win)) {
        quitIfNoUserWindows();
      }
    };

    app.on('browser-window-created', (_, win) => {
      // splash 在创建时已可标记，直接跳过，不入集合。
      if (isSplashScreen(win)) {
        return;
      }

      // 保守：默认视为用户窗口。若后续证明是 pingmeup，会再移除。
      this.#userWindows.add(win);

      // 一次性识别：正常加载 / 加载失败都复核一次。
      // pingmeup host window 采用"首次通知创建、后续复用"策略，
      // 因此这两个 once 监听器对用户窗口是惰性空转的（回调里早 return），
      // 对 pingmeup host window 则是唯一一次的识别时机。
      win.webContents.once('did-finish-load', () => classifyAfterLoad(win));
      win.webContents.once('did-fail-load', () => classifyAfterLoad(win));

      win.once('closed', () => {
        const wasTracked = this.#userWindows.delete(win);
        if (wasTracked) {
          quitIfNoUserWindows();
        }
      });
    });
  }
}

export function terminateAppOnLastWindowClose(
  ...args: ConstructorParameters<typeof ApplicationTerminatorOnLastWindowClose>
) {
  return new ApplicationTerminatorOnLastWindowClose(...args);
}
import { nativeTheme } from 'electron';
import Logger from 'electron-log/main';
import pingmeup from 'pingmeup';
import type { AppModule } from '../AppModule.js';
import type { ModuleContext } from '../types/ModuleContext.js';

/**
 * PingMeUp 通知中心初始化。
 *
 * ## 关于 fallbackToNative：为什么它是 true 而不是 !isLinux
 *
 * README「Platform support」原文：
 *   "Wayland falls back. The protocol does not let a client position its own
 *    windows: setPosition and setBounds are ignored by the compositor...
 *    **Set fallbackToNative: false to attempt the overlay anyway.**"
 *
 * 上一版本为了保住 Linux 的 actions 按钮，强制 fallbackToNative: false，
 * 实测触发 Electron 主进程 shutdown 阶段崩溃（Failed to shutdown +
 * X connection error received），崩点落在 host window 创建后的 0.5-1s 窗口期，
 * 与 README "attempt ... anyway" 警告吻合。
 *
 * 现取舍：**稳定优先**。
 *   - 所有平台 fallbackToNative: true；
 *   - Wayland 用户看到的是系统原生通知（GNOME/KDE 风格，深色是其设计，
 *     位置由 compositor 决定，"上部居中"不是 bug）；
 *   - 富交互能力用 onClick 兜底——原生通知的 onClick 跨平台可靠，
 *     不需要 actions 按钮保留「点击聚焦」的语义。
 *
 * ## 关于 tokens / solidFallback
 *
 * tokens 只影响 pingmeup **host window**（自绘 overlay），
 * 不影响系统原生通知。
 *
 *   - Wayland（wayland === true）：走原生通知，不创建 host window，
 *     tokens 无意义——跳过。
 *   - X11 无 compositor（isLinux && !wayland && transparency === false）：
 *     走 host window 但透明失效，会被合成到实色背景（通常是黑色）；
 *     pingmeup 默认 surface (≈rgba(20,20,24,0.97)) 在实色渲染下变成
 *     近乎纯黑矩形。此时应用接近系统面板基色的 surface + 高对比 fg，
 *     让"实色卡片"看起来是"正经面板"。
 *   - 其它环境：交给 pingmeup 默认值。
 *
 * ## position
 *
 * 不写 `position`（默认为 'auto'）：
 *   - Windows → bottom-right
 *   - macOS   → top-right
 *   - Linux   → top-center（Wayland 下不生效，因为走原生通知）
 * 如需 Linux X11 也右下，显式加 position: 'bottom-right' 即可（一行）。
 *
 * ## 生命周期
 *
 * pingmeup 文档 "Automatic cleanup on before-quit."；本模块不注册清理。
 * 仅在需要随系统主题刷新 tokens 的场景（X11 无 compositor）挂 nativeTheme.on，
 * 并在 before-quit 时解绑，避免监听器泄漏。
 */
class PingMeUpModule implements AppModule {
    async enable({ app }: ModuleContext): Promise<void> {
        await app.whenReady();

        let info: ReturnType<typeof pingmeup.platformInfo> | null = null;
        try {
            info = pingmeup.platformInfo();
        } catch (err) {
            Logger.warn('[PingMeUp] platformInfo() 探测失败，将不做任何平台特化:', err);
        }

        const isLinux = info?.platform === 'linux';
        const isWayland = info?.wayland === true;
        // 只在 X11 无 compositor 时应用实色 tokens。
        // Wayland 走原生通知（不创建 host window），tokens 无意义；
        // info 为 null（探测失败）时按"不做特化"处理。
        const needsSolidFallback =
            isLinux && !isWayland && info?.transparency === false;

        type Config = Parameters<typeof pingmeup.configure>[0];

        /**
         * 每次调用都构造**完整** config 再交给 configure()。
         * 不依赖 configure() 是"合并"还是"替换"语义——README 只承诺
         * "can be called at any time; live windows reapply the layout immediately"。
         */
        const apply = (): void => {
            const base = {
                appName: 'Unigen',
                suppressWhenFocused: false,
                keepAlive: false,
                // 所有平台都走 pingmeup 推荐的稳定路径。
                // Wayland 会自动 fallback 到系统原生通知；actions 按钮会丢失，
                // 由 chat.ts 里的 onClick 兜底聚焦能力。
                fallbackToNative: true,
                theme: 'auto',
            } satisfies Config;

            const config: Config = needsSolidFallback
                ? { ...base, tokens: solidPanelTokens() }
                : base;

            pingmeup.configure(config);
        };

        try {
            apply();
            Logger.debug(
                `[PingMeUp] 已初始化（platform=${info?.platform}, wayland=${isWayland}, transparency=${info?.transparency}, solidTokens=${needsSolidFallback}）。`,
            );

            // Wayland 走原生通知：不涉及 host window 主题，无需监听。
            // X11 无 compositor 时，系统深/浅色切换需要重设 surface / fg。
            if (needsSolidFallback) {
                const onThemeUpdated = () => {
                    if (!app.isReady()) return;
                    try {
                        apply();
                    } catch (err) {
                        Logger.warn('[PingMeUp] 主题切换后重设 tokens 失败:', err);
                    }
                };
                nativeTheme.on('updated', onThemeUpdated);
                app.once('before-quit', () => {
                    nativeTheme.off('updated', onThemeUpdated);
                });
            }

            // if (import.meta.env.DEV && info) {
            //     // 排查"通知外观/位置异常"时，这条日志是第一现场。
            //     Logger.info('[PingMeUp] platformInfo:', info);
            // }
        } catch (err) {
            Logger.warn('[PingMeUp] pingmeup.configure 失败，富通知将不可用:', err);
        }
    }
}

/**
 * 实色面板 tokens（仅用于 X11 无 compositor 的 host window 场景）。
 *
 * 用接近系统面板基色的实色 surface + 高对比 fg，
 * 让"实色渲染"看起来是"正经面板"，而非"黑框 + 深黑卡片"。
 *
 * 0.94 而非 1.0：
 *   - 无合成环境：等价实色（浮点误差级别）；
 *   - 极少数探测失败但实际可透明的场景：保留一点层次。
 *
 * 键名只用 README 明确列出的 surface / fg；其它 token 未验证是否存在，
 * 不引入以避免"设置静默失效"。
 */
function solidPanelTokens(): Record<string, string> {
    const dark = nativeTheme.shouldUseDarkColors;
    return dark
        ? {
            surface: 'rgba(28, 28, 30, 0.94)', // #1c1c1e
            fg: '#f2f2f7',
        }
        : {
            surface: 'rgba(250, 250, 252, 0.94)',
            fg: '#1c1c1e',
        };
}

export function pingMeUpModule(
    ...args: ConstructorParameters<typeof PingMeUpModule>
) {
    return new PingMeUpModule(...args);
}
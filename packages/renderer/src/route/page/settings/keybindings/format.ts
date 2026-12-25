export const isMacPlatform =
    typeof navigator !== "undefined" &&
    /Mac|iPod|iPhone|iPad/.test(navigator.platform);

/**
 * 将 hotkeys-js 的单个 key 片段格式化为可读标签。
 * 与 commands/keycode.ts 的 formatCombo 保持相同的 key 命名约定，
 * 但这里按单个键输出，便于渲染为独立 keycap。
 */
export function formatKeyForDisplay(key: string, mac = isMacPlatform): string {
    if (mac) {
        const map: Record<string, string> = {
            ctrl: "⌃",
            command: "⌘",
            alt: "⌥",
            shift: "⇧",
            return: "↩",
            enter: "↩",
            backspace: "⌫",
            delete: "⌦",
            escape: "Esc",
            esc: "Esc",
            tab: "⇥",
            space: "␣",
            up: "↑",
            down: "↓",
            left: "←",
            right: "→",
            plus: "+",
            pageup: "⇞",
            pagedown: "⇟",
            home: "↖",
            end: "↘",
            capslock: "⇪",
        };
        return map[key] ?? key.toUpperCase();
    }

    const map: Record<string, string> = {
        ctrl: "Ctrl",
        command: "Win",
        alt: "Alt",
        shift: "Shift",
        return: "Enter",
        enter: "Enter",
        backspace: "⌫",
        delete: "Del",
        escape: "Esc",
        esc: "Esc",
        tab: "Tab",
        space: "Space",
        up: "↑",
        down: "↓",
        left: "←",
        right: "→",
        plus: "+",
        pageup: "PageUp",
        pagedown: "PageDown",
        home: "Home",
        end: "End",
        capslock: "Caps",
    };
    return map[key] ?? key.toUpperCase();
}

export function parseComboForDisplay(
    combo: string,
    mac = isMacPlatform,
): string[] {
    if (!combo) return [];
    return combo.split("+").map((key) => formatKeyForDisplay(key, mac));
}
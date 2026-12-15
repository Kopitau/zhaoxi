type Host = Window & { __WAGENT_WINDOWS__?: boolean; __WAGENT_MAC__?: boolean };
const host = globalThis as unknown as Host;
const agent = typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent;
export const windows = !!host.__WAGENT_WINDOWS__ || (!host.__WAGENT_MAC__ && /^Win|Windows NT/i.test(agent));
export const mac = !windows && (!!host.__WAGENT_MAC__ || /Mac/i.test(agent));
export const shortcut = (key: string) => (mac ? "⌘ " + key : "Ctrl+" + key);
export const optionKey = mac ? "Option" : "Alt";
export const portableWindows = !!host.__WAGENT_WINDOWS__;

// Paper can use a different theme from the rest of the app.
let paperDark: boolean | undefined;
export function syncFrame(dark = paperDark ?? document.documentElement.dataset.theme === "dark") {
  if (!portableWindows) return;
  const bridge = (
    window as Window & {
      __TAURI_INTERNALS__?: {
        invoke(command: string, args: { dark: boolean; preference: boolean }): Promise<unknown>;
      };
    }
  ).__TAURI_INTERNALS__;
  void bridge
    ?.invoke("sync_frame", { dark, preference: document.documentElement.dataset.theme === "dark" })
    .catch((error) => console.warn("窗口主题更新失败", error));
}

export function setPaperFrame(dark: boolean | undefined) {
  paperDark = dark;
  syncFrame();
}

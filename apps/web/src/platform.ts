type Host = Window & { __WAGENT_WINDOWS__?: boolean; __WAGENT_MAC__?: boolean };
const host = globalThis as unknown as Host;
const agent = typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent;
export const windows =
  !!host.__WAGENT_WINDOWS__ || (!host.__WAGENT_MAC__ && /^Win|Windows NT/i.test(agent));
export const mac = !windows && (!!host.__WAGENT_MAC__ || /Mac/i.test(agent));
export const shortcut = (key: string) => (mac ? "⌘ " + key : "Ctrl+" + key);
export const optionKey = mac ? "Option" : "Alt";
export const portableWindows = !!host.__WAGENT_WINDOWS__;

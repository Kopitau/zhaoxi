// This is an address card, never a credential exchange. Only pass the saved
// public origin, not a device token, an SSH alias or a pending verification code.
export function mobilePairingCode(value: string): string | null {
  const text = value.trim();
  if (
    !/^https:\/\//iu.test(text) ||
    /[?#\\\u0000-\u001f]|%(?:00|2e|2f|5c|25)|\/\.{1,2}(?:\/|$)/iu.test(text)
  )
    return null;
  try {
    const url = new URL(text);
    if (!url.hostname || url.username || url.password || url.port === "0" || url.pathname.includes("//"))
      return null;
    const server = (url.origin + url.pathname).replace(/\/+$/u, "");
    return server.length <= 480 ? "wagent:server:v1:" + server : null;
  } catch {
    return null;
  }
}

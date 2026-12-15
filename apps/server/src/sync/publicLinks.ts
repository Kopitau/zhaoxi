// Signed URLs can also occur in dedupe keys, Markdown and translated excerpts.
// Skip the local record instead of changing a URL's identity or stripping its
// signature and then publishing the private resource under a different address.
export function containsCredentialLink(value: string): boolean {
  if (!/[?&#@%]/u.test(value)) return false;
  const sensitive =
    /(?:https?:\/\/[^\s/?#@"<>]+@|[?&#;][a-z0-9._~-]{0,64}(?:key(?:id)?|token|signature|sig|secret|password|passwd|pwd|auth|authorization|credential|session(?:id)?|jwt|oauth|bearer)\s*=)/iu;
  if (sensitive.test(value)) return true;
  // Encoded redirect targets and percent-escaped parameter names.
  let decoded = value;
  for (let pass = 0; pass < 2 && /%[a-f\d]{2}/iu.test(decoded); pass++) {
    decoded = decoded.replace(/%([a-f\d]{2})/giu, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    if (sensitive.test(decoded)) return true;
  }
  return false;
}

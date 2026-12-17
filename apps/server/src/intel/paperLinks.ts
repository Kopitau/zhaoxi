// Keep article URLs as provenance. Only map known proceedings paths to their
// official full-text routes. Unknown numeric article IDs are not PDF paths.
export function proceedingsPdfUrl(url: URL): string | null {
  const { hostname, pathname } = url;
  if (
    url.hostname === "openreview.net" &&
    (url.pathname === "/forum" || url.pathname === "/pdf") &&
    /^[a-zA-Z0-9_-]+$/.test(url.searchParams.get("id") ?? "")
  )
    return "https://openreview.net/pdf?id=" + url.searchParams.get("id");
  if (url.hostname === "openaccess.thecvf.com" && url.pathname.includes("/html/"))
    return (
      "https://openaccess.thecvf.com" + url.pathname.replace("/html/", "/papers/").replace(/\.html$/, ".pdf")
    );
  if (url.hostname === "proceedings.mlr.press") {
    const m = /^\/(v\d+)\/([a-z0-9-]+)\.html$/i.exec(url.pathname);
    if (m && Number(m[1]!.slice(1)) <= 202)
      return "https://proceedings.mlr.press/" + m[1] + "/" + m[2] + "/" + m[2] + ".pdf";
    if (m)
      return (
        "https://raw.githubusercontent.com/mlresearch/" + m[1] + "/main/assets/" + m[2] + "/" + m[2] + ".pdf"
      );
  }
  if (
    hostname === "proceedings.neurips.cc" &&
    /^\/paper_files\/paper\/\d{4}\/hash\/[a-f\d]+-Abstract(?:-Conference)?\.html$/iu.test(pathname)
  )
    return (
      "https://proceedings.neurips.cc" +
      pathname
        .replace("/hash/", "/file/")
        .replace("-Abstract", "-Paper")
        .replace(/\.html$/u, ".pdf")
    );
  if (
    hostname === "aclanthology.org" &&
    /^\/(?:\d{4}\.acl-(?:long|short)\.[1-9]\d*|P\d{2}-\d+)\/?$/u.test(pathname)
  )
    return "https://aclanthology.org" + pathname.replace(/\/$/u, "") + ".pdf";
  if (
    hostname === "ojs.aaai.org" &&
    /^\/index\.php\/AAAI\/article\/(?:view|download)\/\d+\/\d+\/?$/u.test(pathname)
  )
    return "https://ojs.aaai.org" + pathname.replace("/view/", "/download/").replace(/\/$/u, "");
  if (hostname === "ijcai.org" || hostname === "www.ijcai.org") {
    const match = /^\/proceedings\/(\d{4})\/(\d+)\/?$/u.exec(pathname);
    if (match) return "https://ijcai.org/proceedings/" + match[1] + "/" + match[2]!.padStart(4, "0") + ".pdf";
  }
  return null;
}

export function incompletePaperText(body: string, pdfUrl: string | null) {
  if (!pdfUrl) return false;
  // Official proceedings fallback pages provide metadata, not the paper.
  if (!pdfUrl.startsWith("https://arxiv.org/pdf/")) return true;
  if (body.trim().length < 1200 && body.split(/\n\s*\n/u, 7).length < 7) return true;
  const hasSections =
    /(?:^|\n)\s*(?:#+\s*)?(?:1\.?\s+)?(?:Introduction|Background|Methods?|Related Work|引言|研究背景)\b/imu.test(
      body,
    ) || /(?:^|\n)#{1,6}\s*[1-9]\d*(?:\.|\s)/mu.test(body);
  return !hasSections && /(?:arXiv:|Download PDF|arxiv\.org\/abs\/|^\s*Abstract\s*:)/imu.test(body);
}

export function resolveArxivPdfUrl(url: string): string | null {
  const parsed = new URL(url);
  const proceedings = proceedingsPdfUrl(parsed);
  if (proceedings) return proceedings;
  if (/^(?:www\.|export\.)?arxiv\.org$/iu.test(parsed.hostname) || parsed.hostname === "huggingface.co") {
    const paper = /^\/(?:abs|html|pdf|papers)\/(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?\/?$/iu.exec(
      parsed.pathname,
    );
    if (paper) return "https://arxiv.org/pdf/" + paper[1];
  }
  return /\.pdf$/iu.test(parsed.pathname) ? url : null;
}

import { createCanvas } from "@napi-rs/canvas";

// The only content on page one is a raster image. A second page exercises
// mixed PDFs, where OCR must not replace native text or break its annotations.
export function scannedPdf(chinese = false) {
  const image = createCanvas(1200, 600);
  const ctx = image.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, 1200, 600);
  ctx.fillStyle = "black";
  ctx.font = "64px sans-serif";
  ctx.fillText("Research library", 90, 150);
  ctx.fillText("Offline reading test 2026", 90, 270);
  if (chinese) {
    ctx.font = '68px "Heiti TC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
    ctx.fillText("强化学习与人工智能", 90, 418);
  }
  const jpg = image.toBuffer("image/jpeg", 95);
  const parts: Buffer[] = [];
  const add = (str: string) => parts.push(Buffer.from(str, "ascii"));
  const position = () => parts.reduce((n, p) => n + p.length, 0);
  const offsets: number[] = [];
  add("%PDF-1.4\n");
  function obj(payload: string, stream?: Buffer) {
    offsets.push(position());
    add(offsets.length + " 0 obj\n<< " + payload);
    if (stream) {
      add(" /Length " + stream.length + " >>\nstream\n");
      parts.push(stream);
      add("\nendstream\n");
    } else add(" >>\n");
    add("endobj\n");
  }
  obj("/Type /Catalog /Pages 2 0 R");
  obj("/Type /Pages /Count 2 /Kids [3 0 R 6 0 R]");
  obj(
    "/Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /XObject << /Scan 4 0 R >> >> /Contents 5 0 R",
  );
  obj(
    "/Type /XObject /Subtype /Image /Width 1200 /Height 600 /BitsPerComponent 8 /ColorSpace /DeviceRGB /Filter /DCTDecode",
    jpg,
  );
  obj("", Buffer.from("q 600 0 0 300 0 0 cm /Scan Do Q"));
  obj(
    "/Type /Page /Parent 2 0 R /MediaBox [0 0 600 300] /Resources << /Font << /F1 7 0 R >> >> /Contents 8 0 R",
  );
  obj("/Type /Font /Subtype /Type1 /BaseFont /Helvetica");
  obj("", Buffer.from("BT /F1 16 Tf 60 180 Td (Preserve the original reader annotations.) Tj ET"));
  const xref = position();
  add("xref\n0 9\n0000000000 65535 f \n");
  for (const n of offsets) add(String(n).padStart(10, "0") + " 00000 n \n");
  add("trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
  return Buffer.concat(parts);
}

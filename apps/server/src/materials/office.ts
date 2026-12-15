import path from "node:path";
import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import * as cfb from "cfb";
import WordExtractor from "word-extractor";

interface Element {
  name: string;
  attrs: Record<string, string>;
  children: Element[];
  text: string;
}
type Images = Map<string, Uint8Array>;

function parseXml(content: Uint8Array) {
  const xml = new TextDecoder("utf-8", { fatal: true }).decode(content);
  const root: Element = { name: "", children: [], attrs: {}, text: "" };
  const stack = [root];
  let nodes = 0;
  const parser = new SaxesParser({ xmlns: false });
  parser.on("doctype", () => {
    throw Error("文档包含不支持的 XML 文档类型。");
  });
  parser.on("opentag", (tag) => {
    if (++nodes > 300_000 || stack.length > 128) throw Error("文档结构过于复杂。");
    const node: Element = {
      name: tag.name.split(":").at(-1)!,
      attrs: tag.attributes,
      children: [],
      text: "",
    };
    stack.at(-1)!.children.push(node);
    stack.push(node);
  });
  parser.on("text", (text) => {
    stack.at(-1)!.text += text;
  });
  parser.on("cdata", (text) => {
    stack.at(-1)!.text += text;
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.write(xml).close();
  return root;
}

function descendants(node: Element, name: string): Element[] {
  return node.children.flatMap((child) => (child.name === name ? [child] : descendants(child, name)));
}

function archive(bytes: Buffer) {
  let size = 0,
    count = 0;
  return unzipSync(bytes, {
    filter: (file) => {
      if (++count > 12_000) throw Error("Office 文档内的文件数量过多。");
      if (
        !/^(?:word|ppt)\//u.test(file.name) ||
        file.name.includes("..") ||
        !/\.(?:xml|rels|png|jpe?g|gif|webp)$/iu.test(file.name)
      )
        return false;
      size += file.originalSize;
      if (size > 96 * 1024 * 1024 || file.originalSize > 24 * 1024 * 1024)
        throw Error("Office 解压后超过大小上限。");
      return true;
    },
  });
}

function parseOffice(bytes: Buffer, format: "docx" | "pptx") {
  const files = archive(bytes);
  const xml = (name: string) => {
    const data = files[name];
    if (!data) throw Error("未找到 Office 正文，请检查文件格式或加密状态。");
    return parseXml(data);
  };
  const images: Images = new Map();
  const related = (file: string) => {
    const dir = path.posix.dirname(file);
    const relPath = dir + "/_rels/" + path.posix.basename(file) + ".rels";
    const targets = new Map<string, string>();
    if (files[relPath])
      for (const { attrs } of descendants(xml(relPath), "Relationship")) {
        if (attrs.TargetMode === "External" || !attrs.Id || !attrs.Target || /^\w+:/u.test(attrs.Target))
          continue;
        const relative = path.posix.resolve("/", dir, attrs.Target).slice(1);
        if (Object.hasOwn(files, relative)) targets.set(attrs.Id, relative);
      }
    return targets;
  };
  function read(file: string) {
    const links = related(file);
    function render(node: Element): string {
      if (node.name === "t") return node.text;
      if (node.name === "tab") return " ";
      if (format === "docx") {
        if (node.name === "br" && node.attrs["w:type"] === "page") return "\0";
        if (
          node.name === "lastRenderedPageBreak" ||
          (node.name === "pageBreakBefore" && !/^(0|false|off)$/iu.test(node.attrs["w:val"] ?? ""))
        )
          return "\u0001";
      }
      if (node.name === "br") return "\n";
      if (node.name === "del" || node.name === "instrText") return "";
      if (node.name === "blip") {
        const target = links.get(node.attrs["r:embed"] ?? "");
        if (!target || !/^(word|ppt)\/media\/.+\.(png|jpg|jpeg|webp|gif)$/iu.test(target)) return "";
        images.set(target, files[target]!);
        return "\n\n![插图](" + encodeURI(target) + ")\n\n";
      }
      if (node.name === "tbl") {
        const rows = descendants(node, "tr").map((tr) =>
          descendants(tr, "tc").map((tc) =>
            tc.children.map(render).join("").trim().replace(/\s+/gu, " ").replaceAll("|", "\\|"),
          ),
        );
        const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
        if (!width) return "";
        if (width > 200 || width * rows.length > 100000) throw Error("表格过大，请拆分后导入。");
        rows.splice(
          1,
          0,
          Array.from({ length: width }, () => "---"),
        );
        return (
          "\n\n" +
          rows
            .map((row) => "| " + Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ") + " |")
            .join("\n") +
          "\n\n"
        );
      }
      const content = node.children.map(render).join("");
      if (node.name !== "p" || !content.trim()) return content;
      const style = descendants(node, "pStyle")[0]?.attrs["w:val"] ?? "";
      const depth = /^(?:heading|标题)\s*([1-6])/iu.exec(style)?.[1];
      const prefix = depth ? "#".repeat(Number(depth)) + " " : descendants(node, "numPr").length ? "- " : "";
      const value = content.trim();
      const leading = /^[\0\u0001]+/u.exec(value)?.[0] ?? "";
      return leading + (value.length > leading.length ? prefix : "") + value.slice(leading.length) + "\n\n";
    }
    return render(xml(file))
      .replace(/\n{3,}/gu, "\n\n")
      .trim();
  }
  const pages: string[] = [];
  if (format === "docx") {
    // XML 1.0 cannot carry NUL text, so the internal boundary cannot
    // collide with a paragraph. Preserve explicit and last-rendered breaks.
    const parts = read("word/document.xml")
      .replace(/\0\s*\u0001|\u0001\s*\0/gu, "\0")
      .replace(/^\u0001+|\u0001+$/gu, "")
      .split(/\0|\u0001+/u)
      .map((s) => s.trim());
    if (parts.length > 10000) throw Error("Word 文档分页过多，请分册导入。");
    pages.push(...parts);
    for (const [file, label] of [
      ["word/footnotes.xml", "脚注"],
      ["word/endnotes.xml", "尾注"],
    ] as const) {
      if (files[file]) {
        const notes = read(file);
        if (notes)
          pages[pages.length - 1] += "\n\n## " + label + "\n\n" + notes.replace(/[\0\u0001]/gu, "\n");
      }
    }
  } else {
    const presentation = "ppt/presentation.xml";
    const order = related(presentation);
    const slideNames = descendants(xml(presentation), "sldId").map((slide) =>
      order.get(slide.attrs["r:id"] ?? ""),
    );
    if (!slideNames.length || slideNames.length > 2000) throw Error("未找到幻灯片，或文件超过 2000 页。");
    for (const [index, file] of slideNames.entries()) {
      if (!file || !/^ppt\/slides\/slide\d+\.xml$/u.test(file)) throw Error("幻灯片目录与正文不一致。");
      let text = read(file);
      const notes = [...related(file).values()].find((name) =>
        /^ppt\/notesSlides\/notesSlide\d+\.xml$/u.test(name),
      );
      if (notes) {
        const note = read(notes);
        if (note && !/^\d+$/u.test(note)) text += "\n\n### 演讲者备注\n\n" + note;
      }
      pages.push("## 第 " + (index + 1) + " 张幻灯片\n\n" + (text || "本页未提取到文字，请查看原文件。"));
    }
  }
  return { pages, images };
}

// Binary PowerPoint text atoms have explicit byte lengths. Do not scan arbitrary
// data or embedded objects for text. Non-ASCII byte text uses the legacy code page.
function legacySlides(data: Buffer) {
  if (data.readUInt32LE() !== 0xe011cfd0) throw Error("这不是有效的 PPT 文件。");
  const storage = cfb.read(data, { type: "buffer" });
  const stream = cfb.find(storage, "PowerPoint Document");
  if (!stream) throw Error("无法读取 PPT，请另存为 PPTX 后导入。");
  const bytes = Buffer.from(stream.content);
  const slides: string[][] = [];
  const outline: string[][] = [];
  function visit(offset: number, end: number, depth: number, slide?: string[]) {
    if (depth > 32) throw Error("幻灯片嵌套层数过多。");
    while (offset + 8 <= end) {
      const version = bytes.readUInt16LE(offset) & 15;
      const type = bytes.readUInt16LE(offset + 2);
      const len = bytes.readUInt32LE(offset + 4);
      const start = offset + 8;
      offset = start + len;
      if (offset > end) throw Error("旧版幻灯片已损坏，请另存为 PPTX。");
      if (type === 1011 && depth > 0) {
        slide = [];
        outline.push(slide);
      }
      if (version === 15) {
        let child = slide;
        if (type === 1006) {
          child = [];
          slides.push(child);
        }
        if (type !== 1008 && type !== 1016) visit(start, offset, depth + 1, child);
      } else if (slide && (type === 4000 || type === 4008)) {
        const value = bytes
          .toString(type === 4000 ? "utf16le" : "latin1", start, offset)
          .replace(/[\r\u000b]+/gu, "\n")
          .replace(/\u0000/gu, "")
          .trim();
        if (value) slide.push(value);
      }
    }
  }
  visit(0, bytes.length, 0);
  const rows = outline.some((s) => s.length) ? outline : slides;
  return rows.map((s, i) => "## 第 " + (i + 1) + " 张幻灯片\n\n" + s.join("\n\n"));
}

export async function extractOffice(bytes: Buffer, ext: string) {
  if (ext === "pptx" || ext === "docx") return parseOffice(bytes, ext);
  if (bytes.length < 512 || bytes.readUInt32LE() !== 0xe011cfd0) throw Error("请检查 Office 文件格式。");
  const pages =
    ext === "ppt" ? legacySlides(bytes) : (await new WordExtractor().extract(bytes)).getBody().split("\f");
  return { pages, images: new Map<string, Uint8Array>() };
}

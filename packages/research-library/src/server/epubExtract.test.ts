import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { LIBRARY_MAX_BODY_CHARS } from "../types.ts";
import { openLibraryDatabase } from "./database.ts";
import {
  buildMinimalEpubBuffer,
  extractEpubFromBuffer,
  extractEpubFromFile,
  readEpubImage,
  readEpubLinks,
  readEpubCover,
} from "./epubExtract.ts";

type Part = readonly [name: string, value: string | number | Buffer];
const container = '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>';

// ZIP32 fixtures use deflated XML and stored, zero-filled image bytes. The file
// test leaves holes for the image bytes, so it does not allocate a giant buffer.
function fixture(opf: string, files: readonly Part[]) {
  const parts: Part[] = [
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", container],
    ["OPS/book.opf", opf],
    ...files,
  ];
  const writes: { offset: number; bytes: Buffer }[] = [];
  const records: Buffer[] = [];
  const zeroChecksums = new Map<number, number>();
  let offset = 0;
  for (const [path, value] of parts) {
    const name = Buffer.from(path);
    const raw = typeof value === "number" ? undefined : Buffer.from(value);
    const method = raw && path !== "mimetype" ? 8 : 0;
    const data = method === 8 ? deflateRawSync(raw!) : raw;
    const size = typeof value === "number" ? value : raw!.length;
    const compressed = data?.length ?? size;
    if (!raw && !zeroChecksums.has(size)) zeroChecksums.set(size, crc32(Buffer.alloc(size)));
    const checksum = raw ? crc32(raw) : zeroChecksums.get(size)!;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const record = Buffer.alloc(46 + name.length);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    local.copy(record, 6, 4, 30);
    record.writeUInt32LE(offset, 42);
    name.copy(record, 46);
    records.push(record);
    writes.push({ offset, bytes: data ? Buffer.concat([local, data]) : local });
    offset += local.length + compressed;
  }
  const directory = Buffer.concat(records);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(records.length, 8);
  end.writeUInt16LE(records.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  writes.push({ offset, bytes: Buffer.concat([directory, end]) });
  return {
    bytes() {
      const result = Buffer.alloc(offset + directory.length + end.length);
      for (const part of writes) part.bytes.copy(result, part.offset);
      return result;
    },
    async write(path: string) {
      const file = await open(path, "wx");
      try {
        for (const part of writes) await file.write(part.bytes, 0, part.bytes.length, part.offset);
      } finally {
        await file.close();
      }
    },
  };
}

const chapter = '<item id="chapter" href="text.xhtml" media-type="application/xhtml+xml"/>';
const one = `<package><manifest>${chapter}</manifest><spine><itemref idref="chapter"/></spine></package>`;

describe("EPUB chapter links", () => {
  it("resolves one page against the book spine, omitting ambiguous labels, external links and missing pages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wagent-links-"));
    try {
      const file = join(dir, "links.epub");
      const xml = `<package><manifest>
       <item id="index" href="nav/toc.xhtml" media-type="application/xhtml+xml"/>
       <item id="one" href="book/one%20part.xhtml" media-type="application/xhtml+xml"/>
       <item id="two" href="book/two.xhtml" media-type="application/xhtml+xml"/>
       <item id="unlisted" href="hidden.xhtml" media-type="application/xhtml+xml"/>
       </manifest><spine><itemref idref="index"/><itemref idref="one"/><itemref idref="two"/></spine></package>`;
      const toc = `<body>
        <a href="../book/one%20part.xhtml#ch"><span>第1章</span> 光 &amp; 影</a>
        <a href="../book/two.xhtml">第二卷</a>
        <a href="../book/one%20part.xhtml">前言</a><a href="../book/two.xhtml">前 言</a>
        <a href="../../../OPS/book/two.xhtml">escape</a><a href="//other.invalid/OPS/book/two.xhtml">remote</a>
        <a href="https://other.invalid/">external</a><a href="file:///book/two.xhtml">absolute</a>
        <a href="other.epub#two">foreign</a><a href="#self">self</a><a href="../hidden.xhtml">absent</a>
        <script><a href="../book/two.xhtml">script</a></script>
      </body>`;
      const bytes = fixture(xml, [
        ["OPS/nav/toc.xhtml", toc],
        ["OPS/book/one part.xhtml", "first"],
        ["OPS/book/two.xhtml", "second"],
        ["OPS/hidden.xhtml", "absent"],
      ]).bytes();
      // Deliberately corrupt the target to prove that only the source XHTML is opened.
      const destination = "OPS/book/two.xhtml";
      bytes[bytes.indexOf(destination) + destination.length] = 0xff;
      const handle = await open(file, "wx");
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      const chapters = ["nav/toc.xhtml", "book/one%20part.xhtml", "book/two.xhtml", "hidden.xhtml"].map(
        (href, index) => ({ chapterIndex: index + 1, href }),
      );
      expect(await readEpubLinks(file, chapters, 1)).toEqual([
        { text: "第1章 光 & 影", targetPage: 2 },
        { text: "第二卷", targetPage: 3 },
      ]);
      expect(await readEpubLinks(file, chapters, 3)).toEqual([]);
      expect(await readEpubLinks(file, chapters, -1)).toEqual([]);
      expect(
        await readEpubLinks(file, [...chapters, { chapterIndex: 5, href: "book/two.xhtml" }], 1),
      ).toEqual([{ text: "第1章 光 & 影", targetPage: 2 }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("EPUB original covers", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const expected = { bytes: png, mime: "image/png" };
  async function read(opf: string, files: readonly Part[] = []) {
    const dir = await mkdtemp(join(tmpdir(), "wagent-cover-"));
    try {
      const file = join(dir, "test.epub");
      await fixture(opf, [["OPS/images/plate 1.png", png], ["OPS/images/decoy.gif", gif], ...files]).write(
        file,
      );
      return await readEpubCover(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  it("prefers a declared EPUB 3 cover over a named fallback, incidental images and old metadata", async () => {
    const xml = `<package><metadata><meta name="cover" content="legacy"/></metadata>
      <manifest><item id="legacy" href="images/decoy.gif" media-type="image/gif"/>
      <item id="front" properties="illustration cover-image" href="images/plate%201.png" media-type="image/png"/></manifest></package>`;
    expect(await read(xml, [["OPS/cover.gif", gif]])).toEqual(expected);
  });
  it("resolves EPUB 2 cover metadata by manifest id, including a namespaced item", async () => {
    const xml = `<opf:package><opf:metadata><opf:meta content="asset" name="cover"/></opf:metadata>
      <opf:manifest><opf:item href="images/plate%201.png" id="asset" media-type="image/png"/></opf:manifest></opf:package>`;
    expect(await read(xml)).toEqual(expected);
  });
  it("resolves guide links, case-insensitive cover filenames and SVG-wrapped XHTML illustrations", async () => {
    const xml = `<package><guide><reference href="Text/front.xhtml#page" type="cover"/></guide></package>`;
    const wrapper = '<body><svg><image xlink:href="../images/plate%201.png"/></svg></body>';
    expect(await read(xml, [["OPS/Text/front.xhtml", wrapper]])).toEqual(expected);
    expect(await read(one, [["OPS/Text/COVER.xhtml", wrapper]])).toEqual(expected);
    expect(await read(one, [["OPS/photos/cover.PNG", png]])).toEqual(expected);
  });
  it("recognizes a dedicated second cover page from a title, a leading heading, nav or NCX", async () => {
    const xml = `<package><manifest>${chapter}<item id="pic" href="title.xhtml" media-type="application/xhtml+xml"/></manifest>
      <spine><itemref idref="chapter"/><itemref idref="pic"/></spine></package>`;
    const first: Part = ["OPS/text.xhtml", '<h1>目录</h1><img src="images/decoy.gif"/>'];
    const img = '<img src="images/plate%201.png"/>';
    for (const heading of ["<head><title>Cover</title></head>", "<h1>封面</h1>"]) {
      expect(await read(xml, [first, ["OPS/title.xhtml", heading + img + "<p>版权信息</p>"]])).toEqual(
        expected,
      );
    }
    for (const [file, props, nav] of [
      ["nav.xhtml", 'properties="nav"', '<nav epub:type="toc"><a href="title.xhtml#page">封面</a></nav>'],
      [
        "toc.ncx",
        'media-type="application/x-dtbncx+xml"',
        '<navPoint><navLabel><text>Cover</text></navLabel><content src="title.xhtml"/></navPoint>',
      ],
    ]) {
      const book = xml.replace("</manifest>", `<item id="toc" href="${file}" ${props}/></manifest>`);
      expect(await read(book, [first, ["OPS/title.xhtml", img], ["OPS/" + file, nav!]])).toEqual(expected);
    }
  });
  it("uses an image immediately after a cover heading and before the copyright section", async () => {
    const book =
      '<h1>封面</h1><img src="images/plate%201.png"/><h2>版权信息</h2><img src="images/decoy.gif"/>';
    expect(await read(one, [["OPS/text.xhtml", book]])).toEqual(expected);
  });
  it("requires corroborating title, TOC, front label, barcode and dimensions on a mixed catalog page", async () => {
    const image = (width: number, height: number) => {
      const bytes = Buffer.from(gif);
      bytes.writeUInt16LE(width, 6);
      bytes.writeUInt16LE(height, 8);
      return bytes;
    };
    const opf = one.replace("</manifest>", '<item id="nav" href="nav.xhtml" properties="nav"/></manifest>');
    const testBook = (
      patch: Partial<{
        title: string;
        toc: string;
        front: string;
        barcode: string;
        first: Buffer;
        second: Buffer;
      }> = {},
    ) => {
      const {
        title = "封面",
        toc = "封面",
        front = "示例图书封面",
        barcode = "ISBN 条形码",
        first = image(300, 440),
        second = image(260, 100),
      } = patch;
      return read(opf, [
        ["OPS/nav.xhtml", `<nav epub:type="toc"><a href="text.xhtml#start">${toc}</a></nav>`],
        [
          "OPS/text.xhtml",
          `<html><head><title>${title}</title></head><body><p id="start">作者及图书信息</p>
         <img alt="${front}" src="images/art.gif"/><p>图书在版编目信息</p><img alt="${barcode}" src="images/code.gif"/></body></html>`,
        ],
        ["OPS/images/art.gif", first],
        ["OPS/images/code.gif", second],
      ]);
    };
    expect(await testBook()).toEqual({ bytes: image(300, 440), mime: "image/gif" });
    expect(await testBook({ title: "封面与前言" })).toBeNull();
    expect(await testBook({ toc: "书名页" })).toBeNull();
    expect(await testBook({ front: "书背及 ISBN 条码" })).toBeNull();
    expect(await testBook({ front: "普通插图" })).toBeNull();
    expect(await testBook({ barcode: "出版商标志" })).toBeNull();
    expect(await testBook({ first: image(340, 240) })).toBeNull();
    expect(await testBook({ second: image(300, 480) })).toBeNull();
  });
  it("never promotes an unrelated first illustration, a back cover, or ambiguous candidates", async () => {
    const img = '<img src="images/decoy.gif"/>';
    for (const page of [
      img,
      "<h1>Introduction</h1>" + img,
      '<h1>封面</h1><img src="https://example.invalid/book.png"/><p>版权信息</p>' + img,
      "<title>封面与前言</title>" + img,
      "<head><title>封面</title></head><p>前言正文</p>" + img,
      "<h1>封面</h1>" + img + '<img src="images/plate%201.png"/>',
    ]) {
      expect(
        await read(one, [
          ["OPS/text.xhtml", page],
          ["OPS/back-cover.png", png],
        ]),
      ).toBeNull();
    }
    expect(
      await read(one, [
        ["OPS/cover.png", png],
        ["OPS/cover.gif", gif],
      ]),
    ).toBeNull();
  });
  it("rejects unsafe cover sources and never serves SVG or malformed rasters", async () => {
    for (const src of [
      "https://example.invalid/cover.png",
      "../../images/plate%201.png",
      "bad.svg",
      "fake.jpg",
    ]) {
      expect(
        await read(one, [
          ["OPS/cover.xhtml", `<img src="${src}"/>`],
          ["OPS/bad.svg", "<svg><script/></svg>"],
          ["OPS/fake.jpg", png],
        ]),
      ).toBeNull();
    }
  });
});

describe("EPUB archive extraction", () => {
  it("reads a >160 MiB illustrated book with thousands of assets through the last chapter", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wagent-illustrated-test-"));
    try {
      const files = Array.from({ length: 2100 }, (_, i): Part => [`OPS/images/${i}.jpg`, 80 * 1024]);
      const images = files
        .map((_, i) => `<item id="img${i}" href="images/${i}.jpg" media-type="image/jpeg"/>`)
        .join("");
      const opf = `<package><metadata><dc:title>图文手册</dc:title></metadata>
        <manifest>${images}${chapter}<item id="end" href="end.xhtml" media-type="application/xhtml+xml"/></manifest>
        <spine><itemref idref="img0"/><itemref idref="chapter"/><itemref idref="end"/></spine></package>`;
      const zip = fixture(opf, [
        ...files,
        ["OPS/text.xhtml", '<h1>第一章</h1><img alt="示意图" src="images/2099.jpg"/>'],
        ["OPS/end.xhtml", "<h1>尾声</h1><p>全文最后一行</p>"],
      ]);
      const path = join(dir, "illustrated.epub");
      await zip.write(path);
      expect((await stat(path)).size).toBeGreaterThan(160 * 1024 * 1024);
      const probe = await open(path, "r");
      const handles = Object.getPrototypeOf(probe) as {
        read(data: Buffer, start: number, length: number, offset: number): Promise<unknown>;
      };
      await probe.close();
      const reads = vi.spyOn(handles, "read");
      let book;
      try {
        book = await extractEpubFromFile(path);
        const bytesRead = reads.mock.calls.reduce((sum, call) => sum + call[2], 0);
        expect(bytesRead).toBeGreaterThan(0);
        expect(bytesRead).toBeLessThan(512 * 1024);
      } finally {
        reads.mockRestore();
      }
      expect(book.title).toBe("图文手册");
      expect(book.pageCount).toBe(2);
      expect(book.chapters[0]?.text).toContain("![示意图](epub-asset://OPS/images/2099.jpg)");
      expect(book.chapters[1]).toMatchObject({
        title: "尾声",
        cfi: "epubcfi(/6/6!)",
        chapterIndex: 2,
      });
      expect(book.pages.at(-1)?.text).toMatch(/全文最后一行$/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retains the whole chapter text past both former limits in storage, with a short preview", () => {
    const chapters = Array.from({ length: 12 }, (_, i) => ({
      title: `Chapter ${i + 1}`,
      html: `<p>${"a".repeat(181_000)} END-${i + 1}</p>`,
    }));
    const book = extractEpubFromBuffer(buildMinimalEpubBuffer({ title: "Long book", chapters }));
    expect(book.body).toHaveLength(LIBRARY_MAX_BODY_CHARS);
    expect(book.pageCount).toBe(12);
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const entry = db.saveEntry({ ...book, kind: "epub", title: "Long book" });
      const state = db.getReadingState(entry.id);
      for (let i = 0; i < chapters.length; i++) {
        expect(state.pages[i]?.extractionStatus).toBe("ok");
        expect(state.pages[i]?.physicalPage).toBe(i + 1);
        expect(state.pages[i]?.text.endsWith(`END-${i + 1}`)).toBe(true);
        expect(state.chapters?.[i]?.text).toBe(state.pages[i]?.text);
      }
    } finally {
      db.close();
    }
  });

  it("respects OPF spine order and CFI slots, prefers the navigation TOC, and falls back to NCX", async () => {
    const opf = `<opf:package><opf:manifest>
      <opf:item id="nav" href="ref/nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>
      <opf:item id="ncx" href="ref/toc.ncx" media-type="application/x-dtbncx+xml"/>
      <opf:item id="a" href="Text/one%20part.xhtml" media-type="application/xhtml+xml"/>
      <opf:item id="b" href="Text/two.xhtml" media-type="application/xhtml+xml"/>
      <opf:item id="extra" href="excluded.xhtml" media-type="application/xhtml+xml"/>
      </opf:manifest><opf:spine><opf:itemref idref="nav"/><opf:itemref idref="b"/>
      <opf:itemref idref="extra" linear="no"/><opf:itemref idref="a"/></opf:spine></opf:package>`;
    const zip = fixture(opf, [
      ["OPS/Text/one part.xhtml", "<h2>Heading</h2><p>Closing words</p>"],
      ["OPS/Text/two.xhtml", "<p>Beginning</p>"],
      [
        "OPS/ref/nav.xhtml",
        `<nav epub:type="landmarks"><a href="../Text/two.xhtml">Cover</a></nav>
      <nav epub:type="toc"><a href="../Text/two.xhtml#start">Opening &amp; overview</a></nav>`,
      ],
      [
        "OPS/ref/toc.ncx",
        `<navMap><navPoint><navLabel><text>Fallback</text></navLabel><content src="../Text/two.xhtml"/></navPoint>
      <navPoint><navLabel><text>Last chapter</text></navLabel><content src="../Text/one%20part.xhtml#last"/></navPoint></navMap>`,
      ],
    ]);
    const result = extractEpubFromBuffer(zip.bytes());
    expect(result.chapters.map((c) => [c.title, c.cfi])).toEqual([
      ["Opening & overview", "epubcfi(/6/4!)"],
      ["Last chapter", "epubcfi(/6/8!)"],
    ]);
    const dir = await mkdtemp(join(tmpdir(), "wagent-nav-test-"));
    try {
      const path = join(dir, "nav.epub");
      await zip.write(path);
      expect(await extractEpubFromFile(path)).toEqual(result);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retains a scanned chapter wrapped in SVG without embedding the underlying image", () => {
    const html = '<svg><title>插图 &amp; 地图</title><image xlink:href="images/page%201.jpg"/></svg>';
    const zip = fixture(one, [
      ["OPS/text.xhtml", html],
      ["OPS/images/page 1.jpg", 1600],
    ]);
    const book = extractEpubFromBuffer(zip.bytes());
    expect(book.pages).toHaveLength(1);
    expect(book.chapters[0]?.text).toBe("![插图 & 地图](epub-asset://OPS/images/page%201.jpg)");
  });

  it("reads only local raster data, including a single SVG wrapper, and rejects unsafe lookups", async () => {
    const dir = await mkdtemp(join(tmpdir(), "wagent-epub-images-"));
    try {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      );
      const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
      const tooWide = Buffer.from(png);
      tooWide.writeUInt32BE(1_000_000, 16);
      const file = join(dir, "images.epub");
      const imagePath = "OPS/images/实物 (1).PNG";
      const zip = fixture(one, [
        [
          "OPS/text.xhtml",
          '<img src="images/实物%20(1).PNG" alt="实物"/><img src="https://example.invalid/cover.png"/>',
        ],
        [imagePath, png],
        ["OPS/images/dot.gif", gif],
        ["OPS/art/wrapper.svg", '<svg><image xlink:href="../images/实物%20(1).PNG"/></svg>'],
        ["OPS/bad.svg", "<svg><script>text</script></svg>"],
        ["OPS/external.svg", '<svg><image href="https://example.invalid/dot.gif"/></svg>'],
        ["OPS/art/nested.svg", '<svg><image href="wrapper.svg"/></svg>'],
        ["OPS/fake.png", "<svg/>"],
        ["OPS/too-wide.png", tooWide],
        ["OPS/wrong.jpg", png],
      ]);
      await zip.write(file);
      const page = (await extractEpubFromFile(file)).pages[0]!;
      expect(page.text).toContain("![实物](epub-asset://OPS/images/%E5%AE%9E%E7%89%A9%20%281%29.PNG)");
      expect(page.text).not.toContain("https:");
      const [direct, wrapped, other] = await Promise.all(
        [imagePath, "OPS/art/wrapper.svg", "OPS/images/dot.gif"].map((path) => readEpubImage(file, path)),
      );
      expect(direct).toEqual({ bytes: png, mime: "image/png" });
      expect(wrapped).toEqual(direct);
      expect(other).toEqual({ bytes: gif, mime: "image/gif" });
      for (const path of [
        "OPS/bad.svg",
        "OPS/external.svg",
        "OPS/art/nested.svg",
        "OPS/fake.png",
        "OPS/too-wide.png",
        "OPS/wrong.jpg",
        "OPS/text.xhtml",
        "/OPS/images/dot.gif",
        "OPS\\\\images\\\\dot.gif",
        "OPS/tmp/../images/dot.gif",
        "OPS/%2e%2e/images/dot.gif",
        "https://example.invalid/cover.png",
        "//example.invalid/cover.png",
        "file:///OPS/images/dot.gif",
        "OPS/images/missing.png",
      ]) {
        expect(await readEpubImage(file, path), path).toBeNull();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not inflate a malformed non-spine document or image", () => {
    const opf = one.replace(
      "</manifest>",
      '<item id="x" href="unused.xhtml" media-type="application/xhtml+xml"/><item id="img" href="cover.png" media-type="image/png"/></manifest>',
    );
    const bytes = fixture(opf, [
      ["OPS/text.xhtml", "<p>OK</p>"],
      ["OPS/unused.xhtml", "ignored"],
      ["OPS/cover.png", "ignored"],
    ]).bytes();
    for (const path of ["OPS/unused.xhtml", "OPS/cover.png"])
      bytes[bytes.indexOf(path) + path.length] = 0xff;
    expect(extractEpubFromBuffer(bytes).chapters[0]?.text).toBe("OK");
  });

  it("enforces cumulative inflation limits and checks actual output size and CRCs", () => {
    const bytes = fixture(one, [["OPS/text.xhtml", "<p>Hello world</p>"]]).bytes();
    const header = bytes.lastIndexOf("OPS/text.xhtml") - 46;
    const changed = (offset: number, value: number) => {
      const b = Buffer.from(bytes);
      b.writeUInt32LE(value, header + offset);
      return b;
    };
    expect(() => extractEpubFromBuffer(changed(24, 64 * 1024 * 1024))).toThrow(/64 MiB/u);
    expect(() => extractEpubFromBuffer(changed(24, 2))).toThrow(/decompress/u);
    expect(() => extractEpubFromBuffer(changed(16, 0))).toThrow(/checksum/u);
    expect(() => extractEpubFromBuffer(changed(42, 0xfffffffe))).toThrow(/outside/u);
  });

  it("rejects ambiguous paths, missing chapters and malformed central directories", () => {
    expect(() =>
      extractEpubFromBuffer(
        fixture(one, [
          ["OPS/text.xhtml", "hello"],
          ["OPS/./text.xhtml", "world"],
        ]).bytes(),
      ),
    ).toThrow(/duplicate/u);
    expect(() => extractEpubFromBuffer(fixture(one, [["../unsafe", "bad"]]).bytes())).toThrow(/unsafe/u);
    expect(() => extractEpubFromBuffer(fixture(one, []).bytes())).toThrow(/Missing EPUB chapter/u);
    const bytes = fixture(one, [["OPS/text.xhtml", "hello"]]).bytes();
    bytes.writeUInt16LE(40_000, bytes.length - 14);
    bytes.writeUInt16LE(40_000, bytes.length - 12);
    expect(() => extractEpubFromBuffer(bytes)).toThrow(/too many entries/u);
    expect(() => extractEpubFromBuffer(bytes.subarray(0, -1))).toThrow(/central directory/u);
  });
});

// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Non-Effect storage package unit tests use node fs/path and deterministic Date.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "vitest";
import { LibraryDuplicateUrlError, LibraryEditConflictError, LibraryValidationError } from "./errors.ts";

import {
  blobExistsOnDisk,
  buildMinimalEpubBuffer,
  extractEpubFromBuffer,
  openLibraryDatabase,
  publishStagedEpubBlob,
  stageEpubBlobFromStream,
} from "./server/libraryServer.ts";

describe("wagent window storage & EPUB extraction", () => {
  it("safely migrates a v4 database to v5 and preserves reading_positions", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-v4-mig-"));
    const dbPath = NodePath.join(tmpDir, "library.sqlite");
    try {
      const legacy = new NodeSqlite.DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE entries (
          rowid INTEGER PRIMARY KEY,
          id TEXT UNIQUE NOT NULL,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          url TEXT UNIQUE,
          body TEXT NOT NULL,
          note TEXT NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          blob_sha256 TEXT,
          blob_bytes INTEGER,
          page_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        ) STRICT;
        CREATE TABLE reading_positions (
          entry_id TEXT PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
          physical_page INTEGER NOT NULL CHECK (physical_page >= 1),
          updated_at TEXT NOT NULL
        ) STRICT;
        INSERT INTO entries (id, kind, title, url, body, note, page_count, created_at, updated_at, revision)
        VALUES ('e1', 'note', 'Legacy Entry', NULL, 'Hello world', '', 5, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 1);
        INSERT INTO reading_positions (entry_id, physical_page, updated_at)
        VALUES ('e1', 3, '2026-01-01T00:00:00Z');
        PRAGMA user_version = 4;
      `);
      legacy.close();

      const db = openLibraryDatabase({ dbPath });
      try {
        const state1 = db.getReadingState("e1");
        expect(state1.physicalPage).toBe(3);
        expect(state1.locationJson).toBeNull();

        db.setReadingPosition("e1", 4, JSON.stringify({ offset: 420 }));
        const state2 = db.getReadingState("e1");
        expect(state2.physicalPage).toBe(4);
        expect(state2.locationJson).toBe(JSON.stringify({ offset: 420 }));
      } finally {
        db.close();
      }
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("safely migrates a v5 database without intel_items.opened_at to v6", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-v5-mig-"));
    const dbPath = NodePath.join(tmpDir, "library.sqlite");
    try {
      const legacy = new NodeSqlite.DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE intel_items (
          id TEXT PRIMARY KEY,
          dedupe_key TEXT UNIQUE NOT NULL,
          portal_id TEXT NOT NULL,
          portal_name TEXT NOT NULL,
          category TEXT NOT NULL,
          title TEXT NOT NULL,
          url TEXT,
          author TEXT,
          published_at TEXT,
          fetched_at TEXT NOT NULL,
          raw_excerpt TEXT NOT NULL DEFAULT '',
          digest_bullets_json TEXT NOT NULL DEFAULT '[]',
          why_it_matters TEXT NOT NULL DEFAULT '',
          relevance_score REAL NOT NULL DEFAULT 0.5,
          matched_focus_json TEXT NOT NULL DEFAULT '[]',
          filtered_out INTEGER NOT NULL DEFAULT 0,
          filter_reason TEXT,
          saved_entry_id TEXT,
          saved_to_module_id TEXT,
          sent_to_t3_at TEXT,
          dismissed INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        INSERT INTO intel_items (id, dedupe_key, portal_id, portal_name, category, title, fetched_at)
        VALUES ('item_legacy', 'legacy:1', 'p1', 'Portal 1', 'paper', 'Legacy Intel Item', '2026-12-01T00:00:00Z');
        PRAGMA user_version = 5;
      `);
      legacy.close();

      const db = openLibraryDatabase({ dbPath });
      try {
        const items = db.listIntelItems({ limit: 10 });
        expect(items).toHaveLength(1);
        expect(items[0]?.id).toBe("item_legacy");
        expect(items[0]?.openedAt).toBeNull();

        const opened = db.updateIntelItemState({ id: "item_legacy", markOpened: true });
        expect(opened.openedAt).toBeTruthy();
      } finally {
        db.close();
      }
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts EPUB chapters, stages/publishes .epub blobs, and returns chapters in reading state", async () => {
    const tmpDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-epub-"));
    const blobsDir = NodePath.join(tmpDir, "blobs");
    try {
      const epubBuffer = buildMinimalEpubBuffer({
        title: "Designing Agent Harnesses",
        chapters: [
          {
            title: "Chapter 1: Tool Loops",
            html: "<p>Agents iterate over structured observations and tool calls.</p>",
          },
          {
            title: "Chapter 2: Memory & Retrieval",
            html: "<p>Unified DeepRead keeps highlights and notes anchored across formats.</p>",
          },
        ],
      });

      const extracted = extractEpubFromBuffer(epubBuffer);
      expect(extracted.title).toBe("Designing Agent Harnesses");
      expect(extracted.pageCount).toBe(2);
      expect(extracted.chapters).toHaveLength(2);
      expect(extracted.chapters[0]?.cfi).toBe("epubcfi(/6/2!)");
      expect(extracted.chapters[1]?.title).toBe("Chapter 2: Memory & Retrieval");

      async function* chunks() {
        yield epubBuffer;
      }
      const staged = await stageEpubBlobFromStream({ blobsDir, chunks: chunks() });
      const published = await publishStagedEpubBlob({ blobsDir, staged });
      expect(blobExistsOnDisk(blobsDir, published.sha256)).toBe(true);

      const db = openLibraryDatabase({ dbPath: ":memory:" });
      try {
        const entry = db.saveEntry({
          kind: "epub",
          title: extracted.title ?? "Book",
          body: extracted.body,
          pages: extracted.pages,
          chapters: extracted.chapters,
          pageCount: extracted.pageCount,
          blobSha256: published.sha256,
          blobBytes: published.bytes,
        });
        const state = db.getReadingState(entry.id);
        expect(state.chapters).toHaveLength(2);
        expect(state.pages).toHaveLength(2);
        db.setReadingPosition(entry.id, 2, JSON.stringify({ cfi: "epubcfi(/6/4!)", chapterIndex: 2 }));
        expect(db.getReadingState(entry.id).locationJson).toContain("epubcfi(/6/4!)");
      } finally {
        db.close();
      }
    } finally {
      await NodeFSP.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("tracks furthest reading progress across modules without completing items or moving backwards", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const entry = db.saveEntry({ kind: "pdf", title: "Paper", pageCount: 10 });
      const subject = db.upsertStudySubject({ name: "Study" });
      const plan = db.upsertStudyPlan({ subjectId: subject.id, name: "Plan", mode: "plan" });
      const items = ["Pending", "Reading", "Completed"].map((name) => {
        const group = db.upsertStudyModule({ planId: plan.id, name });
        return db.upsertStudyItemRecord({ moduleId: group.id, entryId: entry.id, addedFrom: "manual" });
      });
      db.updateStudyItemRecord({ id: items[1]!.id, status: "reading", progressPct: 75 });
      db.updateStudyItemRecord({ id: items[2]!.id, status: "done" });
      const current = (index: number) => db.listStudyTree().items.find((it) => it.id === items[index]!.id);
      db.setReadingPosition(entry.id, 1, JSON.stringify({ anchor: "a", progressPct: 0 }));
      expect(current(0)?.status).toBe("todo");
      db.setReadingPosition(entry.id, 4);
      expect(current(0)).toMatchObject({ status: "reading", progressPct: 40 });
      db.setReadingPosition(entry.id, 4, JSON.stringify({ anchor: "b", progressPct: 46 }));
      db.setReadingPosition(entry.id, 2, JSON.stringify({ anchor: "c", progressPct: 12 }));
      expect(current(0)?.progressPct).toBe(46);
      expect(current(1)?.progressPct).toBe(75);
      expect(current(2)).toMatchObject({ status: "done", progressPct: 100 });
      db.setReadingPosition(entry.id, 10);
      expect(current(0)).toMatchObject({ status: "reading", progressPct: 99 });
      expect(current(2)).toMatchObject({ status: "done", progressPct: 100 });
    } finally {
      db.close();
    }
  });

  it("manages Study hierarchy with unfiled entries and Intel profile revisioning", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const e1 = db.saveEntry({ kind: "note", title: "Paper A", body: "Alpha" });
      const e2 = db.saveEntry({ kind: "note", title: "Unfiled Article", body: "Beta" });

      const subject = db.upsertStudySubject({
        name: "Agent Systems",
        icon: "🤖",
        goal: "Master multi-window harnesses",
      });
      const plan = db.upsertStudyPlan({
        subjectId: subject.id,
        name: "2026 Q4 Plan",
        mode: "plan",
      });
      const mod = db.upsertStudyModule({
        planId: plan.id,
        name: "Eval & Benchmarks",
        goal: "Understand SWE-bench failure modes",
      });
      const item = db.upsertStudyItemRecord({
        moduleId: mod.id,
        entryId: e1.id,
        addedFrom: "intel",
      });

      const tree = db.listStudyTree();
      expect(tree.subjects).toHaveLength(1);
      expect(tree.plans[0]?.mode).toBe("plan");
      expect(tree.items).toHaveLength(1);
      expect(tree.items[0]?.id).toBe(item.id);
      expect(tree.unfiledEntries.map((e) => e.id)).toEqual([e2.id]);

      const updated = db.updateStudyItemRecord({ id: item.id, status: "done" });
      expect(updated.progressPct).toBe(100);

      // Intel profile & director patch lifecycle
      const initialProfile = db.getIntelProfile();
      expect(initialProfile.revision).toBe(1);
      expect(db.listIntelPortals().length).toBeGreaterThanOrEqual(4);

      const proposalMsg = db.appendIntelDirectorMessage({
        role: "assistant",
        content: "已为您生成采编调整草案。",
        proposedPatch: {
          summary: "聚焦 Browser-Use 评测并切换为五点速览",
          addFocus: [{ id: "focus-browser", label: "Browser-Use Eval", weight: 1, expiresAt: null }],
          digestFormatPatch: { style: "5_bullets" },
        },
      });
      expect(proposalMsg.patchStatus).toBe("pending");

      const applied = db.applyIntelProfilePatch({
        baseRevision: 1,
        patch: proposalMsg.proposedPatch!,
        messageId: proposalMsg.id,
      });
      expect(applied.profile.revision).toBe(2);
      expect(applied.profile.digestFormat.style).toBe("5_bullets");
      expect(applied.updatedMessage?.patchStatus).toBe("applied");
      expect(applied.updatedMessage?.resultingRevision).toBe(2);

      const rolledBack = db.rollbackIntelProfile(1);
      expect(rolledBack.profile.revision).toBe(3);
      expect(rolledBack.profile.digestFormat.style).toBe("3_sentence_summary");
    } finally {
      db.close();
    }
  });

  it("reports actual reading positions, local PDF availability and personal annotations in summaries", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-summary-"));
    const db = openLibraryDatabase({
      dbPath: NodePath.join(root, "library.sqlite"),
      now: () => new Date("2026-12-12T10:00:00Z"),
    });
    try {
      const file = "abc1".repeat(16);
      const entry = db.saveEntry({
        kind: "pdf",
        title: "Sample",
        pageCount: 10,
        blobSha256: file,
        blobBytes: 8,
        note: "关注理由：自动生成的说明",
      });
      const read = () => db.listEntries({ query: "Sample" }).items[0];
      const block = { entryId: entry.id, physicalPage: 1, quote: "Body" };
      db.upsertReadingParagraph({
        ...block,
        anchor: "auto",
        analysisPatch: { translation: "译文", summary: "生成的概要" },
      });
      db.upsertReadingParagraph({ ...block, anchor: "hidden", note: "Hidden", hidden: true });
      expect(read()).toMatchObject({
        hasLocalPdf: false,
        lastReadAt: null,
        lastReadPage: null,
        readingProgress: null,
        annotationCount: 0,
      });
      await NodeFSP.mkdir(NodePath.join(root, "blobs"));
      const pdf = NodePath.join(root, "blobs", file + ".pdf");
      await NodeFSP.writeFile(pdf, "%PDF-1.4");
      db.upsertReadingParagraph({
        ...block,
        anchor: "highlight",
        highlighted: true,
        note: "One",
        marked: true,
      });
      db.upsertReadingParagraph({ ...block, anchor: "mark", marked: true });
      db.upsertReadingQuestion({ entryId: entry.id, physicalPage: 2, question: "Why?" });
      db.setReadingPosition(entry.id, 2, JSON.stringify({ anchor: "mark", progressPct: 18 }));
      const expected = {
        hasLocalPdf: true,
        lastReadAt: "2026-12-12T10:00:00.000Z",
        lastReadPage: 2,
        readingProgress: 18,
        annotationCount: 3,
      };
      expect(read()).toMatchObject(expected);
      expect(db.listStudyTree().unfiledEntries[0]).toMatchObject(expected);
      db.updateEntry({
        id: entry.id,
        expectedRevision: entry.revision,
        note: entry.note + "\n\nAdded note",
      });
      await NodeFSP.unlink(pdf);
      db.setReadingPosition(entry.id, 5);
      expect(read()).toMatchObject({
        hasLocalPdf: false,
        lastReadPage: 5,
        readingProgress: 50,
        annotationCount: 4,
      });
      db.setReadingPosition(entry.id, 9, "{bad json");
      expect(read()?.readingProgress).toBe(90);
      db.setReadingPosition(entry.id, 10, JSON.stringify({ progressPct: 100 }));
      expect(read()?.readingProgress).toBe(100);
      db.saveEntry({
        kind: "web",
        title: "Web",
        body: "This is a short article.",
        url: "https://example.org/test",
      });
      expect(db.listEntries({ kind: "web" }).items[0]).toMatchObject({
        hasLocalPdf: false,
        annotationCount: 0,
        lastReadPage: null,
        readingProgress: null,
      });
    } finally {
      db.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("creates study collections atomically, including retries from another process and deleted subjects", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-collection-"));
    const dbPath = NodePath.join(root, "library.sqlite");
    const db = openLibraryDatabase({ dbPath });
    const second = openLibraryDatabase({ dbPath });
    try {
      const a = db.saveEntry({ kind: "note", title: "One", body: "First" });
      const b = db.saveEntry({ kind: "note", title: "Two", body: "Second" });
      const args = {
        requestId: "idem",
        mode: "plan",
        name: "  Study  ",
        entryIds: [b.id, a.id, b.id],
      } as const;
      expect(() => db.createStudyCollection({ ...args, entryIds: [a.id, "missing"] })).toThrow();
      expect(second.listStudyTree()).toMatchObject({ subjects: [], plans: [], modules: [], items: [] });
      const subject = db.createStudyCollection(args);
      expect(subject.name).toBe("Study");
      expect(second.createStudyCollection({ ...args, entryIds: [b.id, a.id] })).toEqual(subject);
      const tree = second.listStudyTree();
      expect(tree.subjects).toHaveLength(1);
      expect(tree.plans[0]).toMatchObject({ subjectId: subject.id, mode: "plan" });
      expect(tree.modules[0]).toMatchObject({ planId: tree.plans[0]!.id });
      expect(tree.items.map((item) => item.entryId)).toEqual([b.id, a.id]);
      expect(
        tree.items.every((item) => item.status === "todo" && item.moduleId === tree.modules[0]!.id),
      ).toBe(true);
      expect(() => db.createStudyCollection({ ...args, mode: "library" })).toThrow();
      const updated = db.upsertStudySubject({ id: subject.id, name: "New name" });
      expect(second.createStudyCollection(args)).toEqual(updated);
      second.deleteStudyNode("subject", subject.id);
      expect(() => db.createStudyCollection(args)).toThrow("已删除");
      expect(db.listStudyTree().subjects).toEqual([]);
      db.createStudyCollection({ ...args, requestId: "new", mode: "library", entryIds: [] });
      expect(db.listStudyTree().plans[0]?.mode).toBe("library");
      expect(db.listStudyTree().modules).toHaveLength(1);
      expect(db.listStudyTree().unfiledEntries).toHaveLength(2);
    } finally {
      db.close();
      second.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("includes older selected entries beyond the recent unfiled limit", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const old = db.saveEntry({ kind: "note", title: "Original", body: "First" });
      for (let i = 0; i < 502; ++i) db.saveEntry({ kind: "note", title: "New " + i, body: "Latest" });
      db.createStudyCollection({ name: "Read", mode: "library", requestId: "one", entryIds: [old.id] });
      const tree = db.listStudyTree();
      expect(tree.items[0]?.entry?.title).toBe("Original");
      expect(tree.unfiledEntries).toHaveLength(500);
    } finally {
      db.close();
    }
  });

  it("hydrates an old VPS PDF in place, atomically indexing the pages and preserving all local work", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "wagent-hydrate-"));
    const dbPath = NodePath.join(root, "library.sqlite");
    const db = openLibraryDatabase({ dbPath });
    const other = openLibraryDatabase({ dbPath });
    const control = new NodeSqlite.DatabaseSync(dbPath);
    try {
      const entry = db.saveEntry({
        title: "Local name",
        url: "https://example.org/book/pdf",
        kind: "pdf",
        note: "My own notes",
        tags: ["vps-sync", "reading-list", "vps-book"],
        body: "OldExcerptBeforeDownload",
      });
      const subject = db.createStudyCollection({
        name: "Test",
        mode: "plan",
        requestId: "study",
        entryIds: [entry.id],
      });
      db.upsertReadingParagraph({
        entryId: entry.id,
        physicalPage: 1,
        anchor: "kept",
        quote: "Old quote",
        marked: true,
        note: "Keep this",
        analysisPatch: { translation: "人工译文", edited: true },
      });
      db.upsertReadingQuestion({ entryId: entry.id, physicalPage: 1, question: "What is new?" });
      db.setReadingPosition(entry.id, 1, JSON.stringify({ anchor: "kept", progressPct: 19 }));
      const before = db.getReadingState(entry.id);
      const input = {
        id: entry.id,
        kind: "pdf",
        expectedRevision: entry.revision,
        blobSha256: "a".repeat(64),
        blobBytes: 100,
        pageCount: 2,
        body: "A unique NewBookBodyToken",
        pages: [
          { physicalPage: 1, text: "A first page", extractionStatus: "ok" },
          { physicalPage: 2, text: "LaterPageToken", extractionStatus: "ok" },
        ],
      } as const;

      control.exec(
        "CREATE TRIGGER fail_late BEFORE INSERT ON entry_pages WHEN new.physical_page=2 BEGIN SELECT RAISE(ABORT,'partial page'); END;",
      );
      expect(() => db.hydrateSyncedBook(input)).toThrow("partial page");
      expect(other.getEntry(entry.id)).toEqual(entry);
      expect(other.getReadingState(entry.id)).toEqual(before);
      expect(other.listEntries({ query: "OldExcerptBeforeDownload" }).total).toBe(1);
      expect(other.listEntries({ query: "NewBookBodyToken" }).total).toBe(0);
      control.exec("DROP TRIGGER fail_late");

      const extracted = {
        ...input,
        title: "Remote title",
        note: "Remote notes",
        url: "https://example.org/other",
      };
      const result = db.hydrateSyncedBook(extracted);
      expect(result).toMatchObject({
        id: entry.id,
        kind: entry.kind,
        url: entry.url,
        title: entry.title,
        note: entry.note,
        tags: entry.tags,
        createdAt: entry.createdAt,
        revision: entry.revision + 1,
        pageCount: 2,
        body: input.body,
        blobSha256: input.blobSha256,
        blobBytes: input.blobBytes,
      });
      expect(other.hydrateSyncedBook(input)).toEqual(result);
      expect(other.listEntries().total).toBe(1);
      expect(other.listEntries({ query: "OldExcerptBeforeDownload" }).total).toBe(0);
      expect(other.listEntries({ query: "NewBookBodyToken" }).items[0]?.id).toBe(entry.id);
      expect(other.listEntries({ query: "LaterPageToken" }).items[0]?.matchedPages).toEqual([2]);
      const state = other.getReadingState(entry.id);
      expect(state.paragraphs).toEqual(before.paragraphs);
      expect(state.questions).toEqual(before.questions);
      expect(state.locationJson).toBe(before.locationJson);
      expect(state.pages).toEqual(input.pages);
      expect(state.insights).toHaveLength(1);
      const snapshot = state.insights.find((s) => s.kind === "vps_book_legacy_excerpt")!;
      expect(JSON.parse(snapshot.payloadJson)).toMatchObject({
        body: entry.body,
        revision: entry.revision,
      });
      expect(other.listStudyTree().subjects[0]?.id).toBe(subject.id);
      expect(other.listStudyTree().items[0]).toMatchObject({ entryId: entry.id, progressPct: 19 });
      expect(() => other.hydrateSyncedBook({ ...input, blobSha256: "b".repeat(64) })).toThrow(
        LibraryEditConflictError,
      );
      expect(() =>
        other.hydrateSyncedBook({
          ...input,
          pages: [input.pages[0], { ...input.pages[1], text: "Replaced page" }],
        }),
      ).toThrow(LibraryEditConflictError);
      expect(() => other.hydrateSyncedBook({ ...input, expectedRevision: result.revision })).toThrow(
        LibraryValidationError,
      );
      const edited = other.updateEntry({
        id: entry.id,
        expectedRevision: result.revision,
        note: "Edited while offline",
      });
      expect(() => db.hydrateSyncedBook(input)).toThrow(LibraryEditConflictError);
      expect(db.getEntry(entry.id)).toEqual(edited);
    } finally {
      control.close();
      other.close();
      db.close();
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("hydrates real EPUB extraction data and rejects malformed chapters or a stale user revision", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const bytes = buildMinimalEpubBuffer({
        title: "Publisher's title",
        chapters: [
          { title: "First", html: "<p>Getting started.</p>" },
          { title: "Second", html: "<p>FinalChapterToken appears later.</p>" },
        ],
      });
      const extracted = extractEpubFromBuffer(bytes);
      const entry = db.saveEntry({
        kind: "epub",
        title: "My book",
        body: "Original synopsis",
        tags: ["vps-sync", "vps-book"],
      });
      const input = {
        id: entry.id,
        expectedRevision: entry.revision,
        kind: "epub" as const,
        blobSha256: "3".repeat(64),
        blobBytes: bytes.length,
        ...extracted,
      };
      for (const bad of [
        { blobBytes: 0 },
        { blobSha256: "bad hash" },
        { pageCount: 3 },
        { chapters: [] },
        { chapters: [extracted.chapters[0]!, extracted.chapters[0]!] },
        { pages: [extracted.pages[0]!, { ...extracted.pages[1]!, physicalPage: 5 }] },
      ])
        expect(() => db.hydrateSyncedBook({ ...input, ...bad })).toThrow(LibraryValidationError);
      expect(db.getEntry(entry.id)).toEqual(entry);
      const edited = db.updateEntry({
        id: entry.id,
        expectedRevision: 1,
        note: "User edit during download",
      });
      expect(() => db.hydrateSyncedBook(input)).toThrow(LibraryEditConflictError);
      expect(db.getEntry(entry.id)).toEqual(edited);
      expect(db.getReadingState(entry.id).insights).toEqual([]);
      const updated = db.hydrateSyncedBook({ ...input, expectedRevision: edited.revision });
      expect(updated.title).toBe("My book");
      expect(updated.note).toBe(edited.note);
      expect(updated.revision).toBe(3);
      expect(db.getEntryChapters(entry.id)).toEqual(extracted.chapters);
      expect(db.getEntryPages(entry.id)).toEqual(extracted.pages);
      expect(db.listEntries({ query: "FinalChapterToken" }).items[0]?.matchedPages).toContain(2);
    } finally {
      db.close();
    }
  });

  it("never hydrates other documents, partially populated sync records, or existing snapshots", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const base = {
        kind: "pdf",
        title: "Local record",
        tags: ["vps-sync", "vps-book"],
        body: "Local content",
      } as const;
      const pages = [{ physicalPage: 1, text: "Page content", extractionStatus: "ok" }] as const;
      const records = [
        db.saveEntry({ ...base, tags: [] }),
        db.saveEntry({ ...base, tags: ["vps-sync"] }),
        db.saveEntry({ ...base, tags: ["vps-book"] }),
        db.saveEntry({ ...base, kind: "epub" }),
        db.saveEntry({ ...base, kind: "note" }),
        db.saveEntry({ ...base, pageCount: 1 }),
        db.saveEntry({ ...base, pages, pageCount: 0 }),
        db.saveEntry({
          ...base,
          chapters: [{ chapterIndex: 1, cfi: "cfi", title: "One", href: "one", text: "Text" }],
        }),
        db.saveEntry({ ...base, blobSha256: "d".repeat(64), blobBytes: 5 }),
        db.saveEntry(base),
      ];
      db.upsertReadingInsight({
        entryId: records.at(-1)!.id,
        kind: "vps_book_legacy_excerpt",
        payloadJson: '{"body":"Do not replace"}',
      });
      for (const entry of records) {
        const state = db.getReadingState(entry.id);
        expect(() =>
          db.hydrateSyncedBook({
            id: entry.id,
            expectedRevision: entry.revision,
            kind: "pdf",
            blobSha256: "d".repeat(64),
            blobBytes: 5,
            pages,
            pageCount: 1,
            body: "New file",
          }),
        ).toThrow(LibraryValidationError);
        expect(db.getEntry(entry.id)).toEqual(entry);
        expect(db.getReadingState(entry.id)).toEqual(state);
      }
    } finally {
      db.close();
    }
  });

  it("accepts a verified second-edition EPUB for an original VPS PDF stub and preserves local renames", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const bytes = buildMinimalEpubBuffer({
        title: "File metadata",
        chapters: [{ title: "Contents", html: "<p>EditionTwoContent</p>" }],
      });
      const extracted = extractEpubFromBuffer(bytes);
      for (const renamed of [false, true]) {
        const sourceId = renamed ? "test_002" : "test_001";
        const pathname = "/api/v1/sources/" + sourceId + "/file";
        const url = "https://legacy.example.org" + pathname;
        const originalTitle = "old-name.pdf";
        const marker = "- 来源：VPS 书库同步（\x60" + sourceId + "\x60）";
        const oldBody = [
          "# " + originalTitle,
          "",
          marker,
          "- 阅读进度：31",
          "- 原件地址：" + url,
          "",
          "## 已同步笔记与划线",
          "- [笔记] 「一段原文」: 保留旧版引用",
        ].join("\n");
        const entry = db.saveEntry({
          kind: "pdf",
          title: renamed ? "My custom title" : originalTitle,
          url,
          body: oldBody,
          tags: ["vps-sync", "vps-book", "important"],
          note: "My local document note",
        });
        db.upsertReadingParagraph({
          entryId: entry.id,
          anchor: "local",
          physicalPage: 1,
          quote: "Quoted",
          note: "Annotation",
          marked: true,
        });
        db.createStudyCollection({
          requestId: sourceId,
          name: "Books",
          mode: "library",
          entryIds: [entry.id],
        });
        const source = {
          id: sourceId,
          version: 2,
          title: "新版中文书名",
          url: "https://new.example.org" + pathname,
        };
        const input = {
          ...extracted,
          id: entry.id,
          kind: "epub" as const,
          expectedRevision: entry.revision,
          source,
          blobBytes: bytes.length,
          blobSha256: "4".repeat(64),
        };
        const book = db.hydrateSyncedBook(input);
        expect(book).toMatchObject({
          id: entry.id,
          title: renamed ? entry.title : source.title,
          url: source.url,
          kind: "epub",
          revision: 2,
          tags: entry.tags,
          note: entry.note,
          pageCount: 1,
        });
        expect(db.hydrateSyncedBook(input)).toEqual(book);
        expect(db.findEntryByUrl(url)).toBeNull();
        expect(db.findEntryByUrl(source.url)).toEqual(book);
        expect(db.listStudyTree().items.find((s) => s.entryId === entry.id)?.entry?.kind).toBe("epub");
        const state = db.getReadingState(entry.id);
        expect(state.chapters).toEqual(extracted.chapters);
        expect(state.paragraphs[0]).toMatchObject({ note: "Annotation", marked: true });
        expect(JSON.parse(state.insights[0]!.payloadJson)).toMatchObject({
          kind: "pdf",
          title: entry.title,
          url,
          body: oldBody,
          revision: entry.revision,
          sourceVersion: 2,
        });
        expect(() => db.hydrateSyncedBook({ ...input, source: { ...source, version: 3 } })).toThrow(
          LibraryEditConflictError,
        );
      }
      expect(db.listEntries().total).toBe(2);
      expect(db.listEntries({ query: "EditionTwoContent" }).total).toBe(2);
    } finally {
      db.close();
    }
  });

  it("rejects ambiguous, unrelated and older editions, disallows downgrades and protects conflicting URLs", () => {
    const db = openLibraryDatabase({ dbPath: ":memory:" });
    try {
      const marker = "- 来源：VPS 书库同步（\x60demo-01\x60）";
      const stem = "/api/v1/sources/demo-01/file";
      const url = "https://old.example.org" + stem;
      const source = { id: "demo-01", version: 2, title: "Book", url: "https://new.example.org" + stem };
      const original = {
        kind: "pdf",
        title: "original",
        tags: ["vps-sync", "vps-book"],
        url,
        body: "# original\n\n" + marker + "\n- 阅读进度：30\n- 原件地址：" + url,
      } as const;
      const entry = db.saveEntry(original);
      const input = {
        id: entry.id,
        expectedRevision: entry.revision,
        kind: "epub",
        pageCount: 1,
        blobBytes: 512,
        body: "Content",
        blobSha256: "5".repeat(64),
        chapters: [{ chapterIndex: 1, title: "One", cfi: "cfi", href: "1.xhtml", text: "Content" }],
        pages: [{ physicalPage: 1, extractionStatus: "ok", text: "Content" }],
      } as const;
      expect(() => db.hydrateSyncedBook(input)).toThrow(LibraryValidationError);
      for (const invalid of [
        { version: 1 },
        { version: 1.5 },
        { id: "demo-02" },
        { url: source.url.replace("01", "02") },
        { url: "http://new.example.org" + stem },
        { url: source.url + "?v=2" },
        { url: "https://new.example.org/api/v1/sources/demo-01/file/extra" },
      ])
        expect(() => db.hydrateSyncedBook({ ...input, source: { ...source, ...invalid } })).toThrow(
          LibraryValidationError,
        );
      for (const [i, bad] of [
        { url: "https://a.example.org" + stem.replace("01", "02") },
        { body: original.body.replace(marker, "Source " + source.id) },
        { body: original.body.replace("demo-01", "demo-02") },
        { body: original.body + "\n" + marker.replace("01", "02") },
        { tags: ["vps-sync"] },
        { pageCount: 1 },
        { blobSha256: "9".repeat(64) },
      ].entries()) {
        const record = db.saveEntry({
          ...original,
          url: "https://other" + i + ".example.org" + stem,
          ...bad,
        });
        expect(() => db.hydrateSyncedBook({ ...input, source, id: record.id })).toThrow(
          LibraryValidationError,
        );
        expect(db.getEntry(record.id)).toEqual(record);
        expect(db.getReadingState(record.id).insights).toHaveLength(0);
      }
      const epub = db.saveEntry({ ...original, kind: "epub", url: "https://epub.example.org" + stem });
      expect(() =>
        db.hydrateSyncedBook({ ...input, source, id: epub.id, kind: "pdf", chapters: [] }),
      ).toThrow(LibraryValidationError);
      const occupied = db.saveEntry({ kind: "note", title: "A different record", url: source.url });
      expect(() => db.hydrateSyncedBook({ ...input, source })).toThrow(LibraryDuplicateUrlError);
      expect(db.getEntry(occupied.id)).toEqual(occupied);
      expect(db.getEntry(entry.id)).toEqual(entry);
      expect(db.getReadingState(entry.id).insights).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

it("upgrades a v9 queue without dropping failures or granting explicit retries", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "zx-v9-"));
  const dbPath = NodePath.join(dir, "library.sqlite");
  try {
    const original = openLibraryDatabase({ dbPath });
    const { id } = original.saveEntry({ kind: "note", title: "Existing", body: "Original body" });
    original.jobs.claim("entry", id);
    original.jobs.fail("entry", id, "Pending review");
    original.close();
    const legacy = new NodeSqlite.DatabaseSync(dbPath);
    legacy.exec("ALTER TABLE background_jobs DROP COLUMN explicit_retry; PRAGMA user_version = 9;");
    legacy.close();
    const upgraded = openLibraryDatabase({ dbPath });
    try {
      expect(upgraded.jobs.restore("entry")).toMatchObject([
        { target_id: id, state: "failed", error: "Pending review", explicit_retry: 0 },
      ]);
    } finally {
      upgraded.close();
    }
  } finally {
    await NodeFSP.rm(dir, { recursive: true, force: true });
  }
});

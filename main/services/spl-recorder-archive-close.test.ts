// Closing the SPL record names what the raw layer captured and then releases
// the service's archive writers, which attendance, events and baptism share. A
// record that reopened meanwhile (the mode dropped, and the same item came back
// a tick later) keeps them: dropping them made its next row build a second
// writer on the same file. A finalize of a record already closed (a split after
// a stop) closes nothing again, and stamps nothing again.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-spl-archive-close-", { home: true });

const { splRecorder } = await import("./spl-recorder.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { sampleArchive } = await import("./archive/sample-archive.js");

type Item = { itemId: string; endedAt: string | null };
type Held = {
  current: { serviceKey: string; serviceDate: string; endedAt: string | null; items: Item[] } | null;
  currentKey: string | null;
  archiveClosing: Promise<void>;
  finalizeRecord(iso?: string): void;
  forget(key: string): boolean;
};
const rec = splRecorder as unknown as Held;
const archive = sampleArchive as unknown as { services: Map<string, unknown> };
const KEY = "st1:plan-close:11am";
const CTX = { serviceKey: KEY, serviceDate: "2026-11-22" };

function openRecord(r: Held, items: Item[] = []) {
  r.current = { ...CTX, endedAt: null, items };
  r.currentKey = KEY;
}

describe("the SPL archive close", () => {
  it("keeps the writers of a record that reopened before the manifest landed", async (t) => {
    let landManifest!: () => void;
    let writing!: () => void;
    const manifestOut = new Promise<void>((resolve) => (writing = resolve));
    t.mock.method(sampleArchive, "writeManifest", () => {
      writing();
      return new Promise<void>((resolve) => (landManifest = resolve));
    });
    sampleArchive.recordEvent(CTX, "pco", "item", "Welcome");
    openRecord(rec);
    rec.finalizeRecord();
    await manifestOut;
    rec.current!.endedAt = null; // the next tick reopens it
    landManifest();
    await rec.archiveClosing;
    assert.ok(archive.services.has(KEY), "the reopened record's writers were dropped");
    rec.forget(KEY);
    await sampleArchive.closeService(KEY);
  });

  it("releases the writers of a record still closed", async (t) => {
    t.mock.method(sampleArchive, "writeManifest", async () => {});
    sampleArchive.recordEvent(CTX, "pco", "item", "Welcome");
    openRecord(rec);
    rec.finalizeRecord();
    await rec.archiveClosing;
    assert.equal(archive.services.has(KEY), false);
    rec.forget(KEY);
  });

  it("releases the writers when the manifest cannot be written, and says so", async (t) => {
    t.mock.method(sampleArchive, "writeManifest", async () => {
      throw new Error("disk full");
    });
    const errors = t.mock.method(console, "error", () => {});
    sampleArchive.recordEvent(CTX, "pco", "item", "Welcome");
    openRecord(rec);
    rec.finalizeRecord();
    await rec.archiveClosing;
    assert.equal(archive.services.has(KEY), false, "a failed manifest kept the writers");
    const lines = errors.mock.calls.map((c) => String(c.arguments[0]));
    assert.equal(lines.filter((l) => l.startsWith("[spl-recorder] could not write the archive manifest")).length, 1);
    rec.forget(KEY);
  });

  it("closes the archive once, however often the record is finalized", async (t) => {
    const manifests = t.mock.method(sampleArchive, "writeManifest", async () => {});
    openRecord(rec, [{ itemId: "a", endedAt: null }]);
    rec.finalizeRecord("2026-11-22T17:00:00.000Z");
    await rec.archiveClosing;
    rec.current!.items.push({ itemId: "b", endedAt: null });
    rec.finalizeRecord("2026-11-22T18:00:00.000Z"); // the split after a stop
    await rec.archiveClosing;
    assert.equal(manifests.mock.callCount(), 1, "a closed record's archive was closed again");
    assert.equal(rec.current!.endedAt, "2026-11-22T17:00:00.000Z");
    assert.equal(rec.current!.items[1].endedAt, null, "an item of a closed record was stamped by a second finalize");
    rec.forget(KEY);
  });
});

describe("the timeline close", () => {
  it("leaves a closed record's items as they are on a second finalize", () => {
    const tl = serviceTimelineRecorder as unknown as Held;
    openRecord(tl, [{ itemId: "a", endedAt: null }]);
    tl.finalizeRecord("2026-11-22T17:00:00.000Z");
    tl.current!.items.push({ itemId: "b", endedAt: null });
    tl.finalizeRecord("2026-11-22T18:00:00.000Z");
    assert.equal(tl.current!.endedAt, "2026-11-22T17:00:00.000Z");
    assert.equal(tl.current!.items[1].endedAt, null, "an item of a closed record was stamped by a second finalize");
    tl.forget(KEY);
  });
});

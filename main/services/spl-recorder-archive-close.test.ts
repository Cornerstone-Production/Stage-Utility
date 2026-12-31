// Closing the SPL record names what the raw layer captured and then releases
// the service's archive writers, which attendance, events and baptism share. A
// record that reopened meanwhile (the mode dropped, and the same item came back
// a tick later) keeps them: dropping them made its next row build a second
// writer on the same file. A finalize of a record already closed (a split after
// a stop) closes nothing again, and stamps nothing again. A write that never
// answers holds up the close of its own service and no other's.

import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { recordConsole } from "./fixtures/console-record.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-spl-archive-close-", { home: true });

const { splRecorder } = await import("./spl-recorder.js");
const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { sampleArchive } = await import("./archive/sample-archive.js");
const { serviceDirName, serviceDirPath } = await import("./archive/archive-paths.js");
const { settles } = await import("./timers.js");

type Item = { itemId: string; endedAt: string | null };
type Held = {
  current: { serviceKey: string; serviceDate: string; endedAt: string | null; items: Item[] } | null;
  currentKey: string | null;
  archiveClosing: { idle(except?: string[]): Promise<void> };
  finalizeRecord(iso?: string): void;
  forget(key: string): boolean;
};
const rec = splRecorder as unknown as Held;
const archive = sampleArchive as unknown as { services: Map<string, unknown> };
const KEY = "st1:plan-close:11am";
const CTX = { serviceKey: KEY, serviceDate: "2026-11-22" };

function openRecord(r: Held, items: Item[] = [], ctx = CTX) {
  r.current = { ...ctx, endedAt: null, items };
  r.currentKey = ctx.serviceKey;
}

/** The first call of `name` whose arguments include a path in `dir` waits until `answer`; every call on a path there is counted. */
function hangFirst(t: TestContext, name: "appendFile" | "rename", dir: string) {
  const real = fsp[name] as (...args: unknown[]) => Promise<void>;
  let answer!: () => void;
  let reach!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const calls: string[] = [];
  t.mock.method(fsp, name, (async (...args: unknown[]) => {
    if (path.dirname(String(args[0])) === dir) {
      calls.push(path.basename(String(args[0])));
      if (calls.length === 1) {
        reach();
        await answered;
      }
    }
    return real(...args);
  }) as never);
  syncBuiltinESMExports();
  t.after(() => {
    answer();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { answer, reached, calls };
}

const manifestFiles = async (ctx: typeof CTX): Promise<string[]> =>
  (JSON.parse(await fsp.readFile(path.join(serviceDirPath(ctx.serviceKey, ctx.serviceDate), "manifest.json"), "utf8")) as { files: string[] }).files;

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
    await rec.archiveClosing.idle();
    assert.ok(archive.services.has(KEY), "the reopened record's writers were dropped");
    rec.forget(KEY);
    await sampleArchive.closeService(KEY);
  });

  it("releases the writers of a record still closed", async (t) => {
    t.mock.method(sampleArchive, "writeManifest", async () => {});
    sampleArchive.recordEvent(CTX, "pco", "item", "Welcome");
    openRecord(rec);
    rec.finalizeRecord();
    await rec.archiveClosing.idle();
    assert.equal(archive.services.has(KEY), false);
    rec.forget(KEY);
  });

  it("releases the writers when the manifest cannot be written, and says so", async (t) => {
    t.mock.method(sampleArchive, "writeManifest", async () => {
      throw new Error("disk full");
    });
    const said = recordConsole(t);
    sampleArchive.recordEvent(CTX, "pco", "item", "Welcome");
    openRecord(rec);
    rec.finalizeRecord();
    await rec.archiveClosing.idle();
    assert.equal(archive.services.has(KEY), false, "a failed manifest kept the writers");
    assert.equal(said.text("error").filter((l) => l.startsWith("[spl-recorder] could not write the archive manifest")).length, 1);
    rec.forget(KEY);
  });

  it("closes the archive once, however often the record is finalized", async (t) => {
    const manifests = t.mock.method(sampleArchive, "writeManifest", async () => {});
    openRecord(rec, [{ itemId: "a", endedAt: null }]);
    rec.finalizeRecord("2026-11-22T17:00:00.000Z");
    await rec.archiveClosing.idle();
    rec.current!.items.push({ itemId: "b", endedAt: null });
    rec.finalizeRecord("2026-11-22T18:00:00.000Z"); // the split after a stop
    await rec.archiveClosing.idle();
    assert.equal(manifests.mock.callCount(), 1, "a closed record's archive was closed again");
    assert.equal(rec.current!.endedAt, "2026-11-22T17:00:00.000Z");
    assert.equal(rec.current!.items[1].endedAt, null, "an item of a closed record was stamped by a second finalize");
    rec.forget(KEY);
  });

  it("closes the next service while a write to the one before never answers, and lets that one's writers go only once it has", { timeout: 20_000 }, async (t) => {
    const A = { ...CTX, serviceKey: "st1:plan-hung:9am" };
    const B = { ...CTX, serviceKey: "st1:plan-hung:11am" };
    const folderA = serviceDirName(A.serviceKey, A.serviceDate);
    const hung = hangFirst(t, "appendFile", serviceDirPath(A.serviceKey, A.serviceDate));
    sampleArchive.recordEvent(A, "pco", "item", "Welcome");
    await hung.reached;
    openRecord(rec, [], A);
    rec.finalizeRecord();
    sampleArchive.recordEvent(B, "pco", "item", "Welcome");
    openRecord(rec, [], B);
    rec.finalizeRecord();

    assert.ok(await settles(rec.archiveClosing.idle([folderA]), 3_000), "the next service's close waited for the hung one's");
    assert.deepEqual(await manifestFiles(B), ["events.csv"]);
    assert.equal(archive.services.has(B.serviceKey), false, "the next service's writers were not released");

    // Still its one writer: a row recorded now queues behind the hung write.
    sampleArchive.recordEvent(A, "pco", "item", "Song");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(archive.services.has(A.serviceKey), "a writer was let go with its write unanswered");
    assert.deepEqual(hung.calls, ["events.csv"], "a second write reached a file whose first had not answered");

    hung.answer();
    await rec.archiveClosing.idle();
    assert.deepEqual(await manifestFiles(A), ["events.csv"]);
    assert.equal(archive.services.has(A.serviceKey), false);
    rec.forget(B.serviceKey);
  });

  it("leaves the newer manifest after a close, a reopen and a close again", { timeout: 20_000 }, async (t) => {
    const ctx = { ...CTX, serviceKey: "st1:plan-reclose:11am" };
    // The first close's manifest is written and waiting to be renamed into place.
    const first = hangFirst(t, "rename", serviceDirPath(ctx.serviceKey, ctx.serviceDate));
    sampleArchive.recordEvent(ctx, "pco", "item", "Welcome");
    openRecord(rec, [], ctx);
    rec.finalizeRecord();
    await first.reached;
    rec.current!.endedAt = null; // the next tick reopens it
    sampleArchive.recordAttendance(ctx, { attendance: 1 });
    rec.finalizeRecord();
    // Long enough for a second close that did not wait its turn to finish.
    await settles(rec.archiveClosing.idle(), 300);
    first.answer();
    await rec.archiveClosing.idle();
    assert.deepEqual(await manifestFiles(ctx), ["attendance.csv", "events.csv"], "the older manifest landed over the newer one");
    rec.forget(ctx.serviceKey);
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

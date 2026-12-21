// Closing the SPL record releases the service's archive writers once its
// manifest is written. That write flushes every queued row first, so a record
// that reopened meanwhile (the mode dropped, and the same item came back a tick
// later) was appending to the entry the close then dropped, and its next row
// built a second writer on the same file while the first could still be
// writing. A record open again when the manifest lands keeps its writers.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-spl-archive-close-", { home: true });

const { splRecorder } = await import("./spl-recorder.js");
const { sampleArchive } = await import("./archive/sample-archive.js");

type Held = {
  current: { serviceKey: string; serviceDate: string; endedAt: string | null; items: unknown[] } | null;
  currentKey: string | null;
  finalizeRecord(iso?: string): void;
  forget(key: string): boolean;
};
const rec = splRecorder as unknown as Held;
const KEY = "st1:plan-close:11am";

function openRecord() {
  rec.current = { serviceKey: KEY, serviceDate: "2026-11-22", endedAt: null, items: [] };
  rec.currentKey = KEY;
}

describe("the SPL archive close", () => {
  it("keeps the writers of a record that reopened before the manifest landed", async (t) => {
    let landManifest!: () => void;
    t.mock.method(sampleArchive, "writeManifest", () => new Promise<void>((resolve) => (landManifest = resolve)));
    const closed = t.mock.method(sampleArchive, "closeService", () => {});
    openRecord();
    rec.finalizeRecord();
    rec.current!.endedAt = null; // the next tick reopens it
    landManifest();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(closed.mock.callCount(), 0, "the reopened record's writers were dropped");
    rec.forget(KEY);
  });

  it("releases the writers of a record still closed", async (t) => {
    t.mock.method(sampleArchive, "writeManifest", async () => {});
    const closed = t.mock.method(sampleArchive, "closeService", () => {});
    openRecord();
    rec.finalizeRecord();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(closed.mock.calls.map((c) => c.arguments[0]), [KEY]);
    rec.forget(KEY);
  });
});

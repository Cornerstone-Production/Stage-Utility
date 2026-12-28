// A debounced save of an open record that fails is tried again.
//
// persistNow cleared `dirty` before the write and its catch only logged, so a
// failed write waited for the next change to be tried again. The timeline
// schedules a save only on an item change, so one failed write left the disk
// without the current item for a whole sermon, and a crash then lost it.
//
// Driven through the timeline recorder's own schedulePersist with the clock
// mocked and the store's upsert stubbed.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import type { ServiceTimeline } from "../types/stage.js";
import { recordConsole } from "./fixtures/console-record.js";
import { timelineRecord } from "./fixtures/history-records.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-persist-retry-", { home: true });

const { serviceTimelineRecorder } = await import("./service-timeline-recorder.js");
const { serviceTimelineStore } = await import("./service-timeline-store.js");

type Held = {
  current: ServiceTimeline | null;
  currentKey: string | null;
  persistDebounceMs: number;
  schedulePersist(): void;
  forget(key: string): boolean;
};
const rec = serviceTimelineRecorder as unknown as Held;
const KEY = "st1:plan-retry:11am";

/** Let the stubbed write's promise settle. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

let said: ReturnType<typeof recordConsole>;
beforeEach((t) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-11-22T17:05:00.000Z") });
  said = recordConsole(t);
  rec.current = timelineRecord({ serviceKey: KEY, endedAt: null });
  rec.currentKey = KEY;
});

afterEach(() => {
  rec.forget(KEY);
  mock.timers.reset();
});

describe("a failed save of the open record", () => {
  it("is tried again with no further change, and logged once for the streak", async (t) => {
    let calls = 0;
    t.mock.method(serviceTimelineStore, "upsert", async () => {
      calls += 1;
      if (calls <= 2) throw new Error("disk full");
    });
    rec.schedulePersist();
    for (let i = 0; i < 3; i++) {
      mock.timers.tick(rec.persistDebounceMs);
      await settle();
    }
    assert.equal(calls, 3, "the save was not tried again after it failed");
    assert.equal(said.text("log", "error").filter((l) => l.includes("persist failed")).length, 1, said.text("log", "error").join("\n"));
    assert.equal(said.text("log", "error").filter((l) => l.includes("saved") && l.includes(KEY)).length, 1, said.text("log", "error").join("\n"));
    mock.timers.tick(rec.persistDebounceMs * 3);
    await settle();
    assert.equal(calls, 3, "a save that landed is not repeated");
  });

  it("is not tried again for a record History deleted meanwhile", async (t) => {
    let calls = 0;
    t.mock.method(serviceTimelineStore, "upsert", async () => {
      calls += 1;
      throw new Error("disk full");
    });
    rec.schedulePersist();
    mock.timers.tick(rec.persistDebounceMs);
    await settle();
    rec.forget(KEY);
    mock.timers.tick(rec.persistDebounceMs * 3);
    await settle();
    assert.equal(calls, 1);
  });
});

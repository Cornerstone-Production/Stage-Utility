// Two things the attendance recorder's pre-service ramp and SenSource outages
// must not lose.
//
// The ramp record is open and sampled every tick before the service starts,
// with no running tick, so isRecording (which measures the gap since the last
// running tick) answered false for it: History let a delete or merge through
// on a record still being appended, and the next tick wrote it back.
//
// The service start stamp was set without marking the record changed, so with
// SenSource offline (no sample to save it with) it was neither saved nor
// published, and a restart lost it.
//
// Driven through the real recorder's onLiveTick with the clock mocked.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";

import type { PcoLiveDTO, ServiceAttendance } from "../types/stage.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { readForState } from "./fixtures/live-dto.js";

tempDataDir("stage-attendance-ramp-", { home: true });

const { settingsStore } = await import("./settings-store.js");
await settingsStore.patch({ timezone: "America/Chicago" });

const { stageController } = await import("./stage-controller.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { attendanceStore } = await import("./attendance-store.js");
const { sensourceService } = await import("./sensource-service.js");
const { captureConsole } = await import("./fixtures/capture-console.js");
const { isServiceLive } = await import("./history-edit.js");

type Held = { current: ServiceAttendance | null; currentKey: string | null; lastLiveAt: number; forget(key: string): boolean };
const rec = attendanceRecorder as unknown as Held;

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const ELEVEN = Date.parse("2026-11-22T17:00:00.000Z");
const planId = "plan-ramp";
const KEY = `st1:${planId}:11am`;

function live(atMs: number, itemId: string | null): PcoLiveDTO {
  return {
    mode: itemId ? "item" : "preservice",
    currentItemId: itemId,
    label: itemId,
    itemType: itemId ? "item" : null,
    lengthSec: null,
    liveStartAt: itemId ? iso(atMs) : null,
    targetAt: null,
    serverNow: iso(atMs),
    currentItemTitle: itemId,
    nextItemTitle: null,
    serviceTimeId: "11am",
    serviceTimeStartsAt: iso(ELEVEN),
    serviceEnded: false,
    beforeServiceStart: false,
  } as PcoLiveDTO;
}

async function tick(atMs: number, itemId: string | null) {
  mock.timers.setTime(atMs);
  await attendanceRecorder.onLiveTick(live(atMs, itemId), readForState(stageController.getState()));
}

beforeEach((t) => {
  mock.timers.enable({ apis: ["Date", "setTimeout"] });
  captureConsole(t as TestContext, "log", "warn", "error");
  (stageController as unknown as { getState(): unknown }).getState = () => ({
    serviceTypeId: "st1",
    serviceTypeName: "Service",
    planId,
    planTitle: "Ramp",
    planSeriesTitle: null,
  });
  rec.current = null;
  rec.currentKey = null;
  rec.lastLiveAt = 0;
});

afterEach(async () => {
  rec.forget(KEY);
  rec.current = null;
  rec.currentKey = null;
  mock.timers.tick(61_000);
  mock.timers.reset();
  await attendanceStore.delete(KEY);
});

describe("the arrival ramp is recording", () => {
  it("a ramp record sampled before the service starts reads as live", async (t) => {
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: 120, occupancy: 100 } }) as never);
    await tick(ELEVEN - 20 * MIN, null);
    await tick(ELEVEN - 19 * MIN, null);
    assert.equal(rec.currentKey, KEY, "precondition: the ramp opened the 11am record");
    assert.equal(rec.current?.endedAt, null, "precondition: the ramp record is open");
    assert.equal(attendanceRecorder.isRecording(KEY), true, "the open ramp record does not read as recording");
    assert.equal(isServiceLive(KEY), true, "History would let an edit through on the open ramp record");
  });

  it("a ramp record no tick has reached for the service gap is not live", async (t) => {
    t.mock.method(sensourceService, "getLatest", () => ({ connected: true, total: { attendance: 120, occupancy: 100 } }) as never);
    await tick(ELEVEN - 40 * MIN, null);
    mock.timers.setTime(ELEVEN - 29 * MIN);
    assert.equal(attendanceRecorder.isRecording(KEY), false);
  });
});

describe("the service start with SenSource offline", () => {
  it("is saved, though no sample comes to save it with", async (t) => {
    t.mock.method(sensourceService, "getLatest", () => ({ connected: false, total: { attendance: null, occupancy: null } }) as never);
    const upsert = t.mock.method(attendanceStore, "upsert");
    await tick(ELEVEN, "welcome");
    await tick(ELEVEN + 1_000, "welcome");
    mock.timers.tick(10_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const saved = upsert.mock.calls.map((c) => (c.arguments[0] as ServiceAttendance).serviceStartedAt);
    assert.ok(saved.length > 0, "the record carrying the service start was never saved");
    assert.ok(saved.every((s) => s != null), JSON.stringify(saved));
  });
});

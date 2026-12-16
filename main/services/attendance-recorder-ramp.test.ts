// The attendance recorder stamped the service start without marking the
// record changed, so with SenSource offline (no sample to save it with) it was
// neither saved nor published, and a restart lost it.
//
// Driven through the real recorder's onLiveTick with the clock mocked.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";

import type { PcoLiveDTO, ServiceAttendance } from "../types/stage.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-attendance-ramp-", { home: true });

const { settingsStore } = await import("./settings-store.js");
await settingsStore.patch({ timezone: "America/Chicago" });

const { stageController } = await import("./stage-controller.js");
const { attendanceRecorder } = await import("./attendance-recorder.js");
const { attendanceStore } = await import("./attendance-store.js");
const { sensourceService } = await import("./sensource-service.js");
const { captureConsole } = await import("./fixtures/capture-console.js");

type Held = { current: ServiceAttendance | null; currentKey: string | null; lastLiveAt: number; forget(key: string): boolean };
const rec = attendanceRecorder as unknown as Held;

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
  await attendanceRecorder.onLiveTick(live(atMs, itemId));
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

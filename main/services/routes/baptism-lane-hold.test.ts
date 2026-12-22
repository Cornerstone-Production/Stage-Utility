// GET /api/baptism/lane while an archive import holds a service folder. The
// read waited on every hold in the archive, so the Baptisms tab for one service
// stalled for the whole of an import of another, and for ever on one stuck on
// the disk. It now waits only for its own folder, and only for a bound; when
// the rows held back are written, the lane is pushed again.
//
// The real route, the real timer and a real import; fs is wrapped only to hold
// the import at the moment it writes a file.

import assert from "node:assert/strict";
import { test } from "node:test";
import fsp from "node:fs/promises";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";

import type { BaptismSpan } from "../archive/baptism-lane.js";
import { sleep } from "../baptism-save-harness.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";
import { captureConsole } from "../fixtures/capture-console.js";

tempDataDir("stage-baptism-lane-hold-", { home: true });

const { historyRoutes, laneLimits } = await import("./history-routes.js");
const { callRoute } = await import("./route-harness.js");
const { serviceTimelineStore } = await import("../service-timeline-store.js");
const { serviceTimelineRecorder } = await import("../service-timeline-recorder.js");
const { baptismTimerService: timer } = await import("../baptism-timer-service.js");
const { addBroadcastListener } = await import("../broadcaster.js");
const { serviceDirPath } = await import("../archive/archive-paths.js");
const { sampleArchive } = await import("../archive/sample-archive.js");
const { buildArchive, importArchive } = await import("../archive/archive-bundle.js");

const DATE = "2026-09-27";
type Held = { current: { serviceKey: string; serviceDate: string; endedAt: string | null } | null };
const recorder = serviceTimelineRecorder as unknown as Held;

function timeline(serviceKey: string, planTitle = "Sunday") {
  return {
    serviceKey, serviceTypeId: "st1", serviceTypeName: null, planId: "plan1", planTitle, seriesTitle: null,
    serviceDate: DATE, serviceTimeId: serviceKey.split(":")[2], serviceTimeStartsAt: null,
    startedAt: `${DATE}T15:00:00.000Z`, endedAt: null, items: [],
  };
}

const lane = (serviceKey: string) => callRoute(historyRoutes, `/api/baptism/lane?serviceKey=${encodeURIComponent(serviceKey)}`);
const shape = (spans: BaptismSpan[]) => spans.map((s) => `${s.kind} ${s.person}${s.endedAt === null ? " (running)" : ""}`);
const timedOut = Symbol("timed out");
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, sleep(ms).then(() => timedOut)]);

/** Two services recorded and saved, then edited here so a merge-mode import of the archive touches both. */
async function archived(keys: string[]): Promise<Uint8Array> {
  for (const k of keys) {
    await serviceTimelineStore.upsert(timeline(k) as never);
    recorder.current = { serviceKey: k, serviceDate: DATE, endedAt: null };
    timer.reset();
    timer.setMode("grouped");
    timer.start();
    await sleep(10);
    timer.finish();
  }
  recorder.current = null;
  await sampleArchive.flush();
  const zip = await buildArchive();
  for (const k of keys) await serviceTimelineStore.upsert(timeline(k, "Sunday (edited)") as never);
  return zip;
}

/**
 * Run a merge-mode import of `zip`, held at its first write into `key`'s
 * folder until `during` returns. `during` runs here, outside the import, as a
 * request from the panel would: inside it, flush() refuses to wait for a hold
 * the caller itself is under.
 */
async function importHeldAt(zip: Uint8Array, key: string, during: () => Promise<void>): Promise<void> {
  const dir = serviceDirPath(key, DATE);
  const realRename = fsp.rename;
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  let go!: () => void;
  const going = new Promise<void>((resolve) => (go = resolve));
  let fired = false;
  (fsp as any).rename = async (from: unknown, to: unknown) => {
    if (!fired && String(to).startsWith(dir + path.sep)) {
      fired = true;
      arrive();
      await going;
    }
    return (realRename as any)(from, to);
  };
  syncBuiltinESMExports();
  try {
    const importing = importArchive(zip, { mode: "merge" });
    const first = await Promise.race([arrived.then(() => null), importing.then(() => "the import never wrote into the held folder")]);
    assert.equal(first, null);
    try {
      await during();
    } finally {
      go();
    }
    await importing;
  } finally {
    (fsp as any).rename = realRename;
    syncBuiltinESMExports();
  }
}

test("a lane read is not held up by an import of another service", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const A = "st1:plan1:3101", B = "st1:plan1:3102";
  const zip = await archived([A, B]);
  let answer: unknown = null;
  await importHeldAt(zip, B, async () => {
    answer = await within(lane(A), 1_000);
  });
  assert.notEqual(answer, timedOut, "the lane for one service waited on an import of another");
  assert.deepEqual(shape(((answer as { json: { spans: BaptismSpan[] } }).json).spans), ["testimony 1"]);
});

test("a lane read on a held folder answers what is on disk within the bound, and is pushed again once the press is written", async (t) => {
  captureConsole(t, "log", "warn", "error");
  const saved = { ...laneLimits };
  laneLimits.waitMs = 100;
  t.after(() => Object.assign(laneLimits, saved));
  const A = "st1:plan1:3103";
  const zip = await archived([A]);
  const pushes: string[] = [];
  addBroadcastListener((channel, payload) => {
    if (channel === "baptism:state") pushes.push(String((payload as { serviceKey?: string }).serviceKey));
  });
  let answer: unknown = null;
  await importHeldAt(zip, A, async () => {
    // A press while the import holds the folder: its row waits.
    recorder.current = { serviceKey: A, serviceDate: DATE, endedAt: null };
    timer.reset();
    timer.setMode("grouped");
    timer.start();
    pushes.length = 0;
    answer = await within(lane(A), 1_000);
  });
  assert.notEqual(answer, timedOut, "the lane read waited on the hold past its bound");
  assert.deepEqual(shape(((answer as { json: { spans: BaptismSpan[] } }).json).spans), ["testimony 1"], "the held press was read before it was written");
  assert.ok(pushes.includes(A), "the lane was not pushed again once the held press was written");
  const after = await lane(A);
  assert.deepEqual(shape((after.json as { spans: BaptismSpan[] }).spans), ["testimony 1", "testimony 1 (running)"]);
  timer.reset();
  recorder.current = null;
});

test("flush() inside withHold on a folder it holds throws rather than waiting for itself", async () => {
  for (const folder of ["self-flush", undefined]) {
    const got = await within(sampleArchive.withHold(["self-flush"], () => sampleArchive.flush(folder)).then(() => "returned", (err: unknown) => err), 1_000);
    assert.ok(got instanceof Error && /would never return/.test(got.message), `flush(${String(folder)}) inside its own hold: ${String(got)}`);
  }
  // Another folder is fine.
  await sampleArchive.withHold(["self-flush"], () => sampleArchive.flush("another"));
});

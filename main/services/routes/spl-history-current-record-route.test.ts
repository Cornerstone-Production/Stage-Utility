// GET /api/spl/history/:key — the SPL history record for one service.
//
// The store persists on a 60s debounce (spl-recorder.ts), so a service that
// started seconds ago has no record in the store yet. Answering from the
// store alone reads that gap as "no sound recorded" — the row shows the flash
// for up to a minute after a fresh service starts, and again for up to a
// minute after a restart's resume-rebuild. Driven through the real route and
// the real recorder singleton (not a stub), because what is under test is
// exactly the gap between what the recorder holds in memory and what has
// reached disk — the same gap baptismLaneFor (history-routes.ts) already
// closes for the timeline recorder.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { splRecord } from "../fixtures/history-records.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

tempDataDir("stage-spl-history-current-", { home: true });

const { statusRoutes } = await import("./status-routes.js");
const { callRoute } = await import("./route-harness.js");
const { splHistoryStore } = await import("../spl-history-store.js");
const { splRecorder } = await import("../spl-recorder.js");
const { serviceDirPath } = await import("../archive/archive-paths.js");

type Held = { current: { serviceKey: string; endedAt: string | null; meterId: string | null } | null };
const recorder = splRecorder as unknown as Held;

const record = (serviceKey: string, meterId: string) => splRecord({ serviceKey, meterId, endedAt: null, items: [] });

async function get(key: string) {
  return callRoute(statusRoutes, `/api/spl/history/${encodeURIComponent(key)}`);
}

describe("GET /api/spl/history/:key", () => {
  it("answers the recorder's live record when its key matches, before the persist debounce has written it", async () => {
    const key = "st-1:909:2251";
    recorder.current = record(key, "meter-1");
    try {
      assert.equal(await splHistoryStore.get(key), null, "sanity: the store has not seen this service yet");
      const out = await get(key);
      assert.equal(out.status, 200);
      assert.equal(
        (out.json as { meterId: string | null } | null)?.meterId,
        "meter-1",
        "answered the store's null instead of the recorder's live record",
      );
    } finally {
      recorder.current = null;
    }
  });

  it("still answers the store when the recorder is holding a DIFFERENT key", async () => {
    const key = "st-1:909:2252";
    await splHistoryStore.upsert(record(key, "meter-2"));
    recorder.current = record("st-1:909:elsewhere", "meter-3");
    try {
      const out = await get(key);
      assert.equal(out.status, 200);
      assert.equal((out.json as { meterId: string | null }).meterId, "meter-2");
    } finally {
      recorder.current = null;
    }
  });

  it("answers null for a key no record names and the recorder is not holding", async () => {
    recorder.current = null;
    const out = await get("nope:nope:nope");
    assert.equal(out.status, 200);
    assert.equal(out.json, null);
  });
});

describe("GET /api/spl/history/:key/series", () => {
  it("draws a service still recording, before the persist debounce has written its record", async () => {
    const key = "st-1:909:2254";
    const rec = record(key, "meter-4");
    const dir = serviceDirPath(key, rec.serviceDate);
    await fs.mkdir(dir, { recursive: true });
    const t0 = Date.parse(rec.startedAt);
    const rows = Array.from({ length: 60 }, (_, i) => `${new Date(t0 + i * 1000).toISOString()},item-a,Message,85,81`);
    await fs.writeFile(path.join(dir, "spl.csv"), ["at,itemId,item,SPL A Fast,LAeq 1", ...rows].join("\n"));
    recorder.current = rec;
    try {
      assert.equal(await splHistoryStore.get(key), null, "sanity: the store has not seen this service yet");
      const out = await callRoute(statusRoutes, `/api/spl/history/${encodeURIComponent(key)}/series?metric=LAeq%201&bucket=10`);
      assert.equal(out.status, 200, "a service recording right now answered 404 for its own sound chart");
      assert.ok((out.json as { buckets: unknown[] }).buckets.length > 0);
    } finally {
      recorder.current = null;
    }
  });
});

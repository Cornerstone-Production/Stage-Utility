// The elapsed clock on a Resi stream must time the BROADCAST, not us.
//
// Resi's encoder status carries a state and no start time — the published Go
// Live API cannot answer this at all, which is why resi-service rides an
// undocumented one — so the only start we can derive is the moment we watched it
// change. The old code took any first sighting as the start, so configuring the
// integration during a service put 0:00 on the wall over a broadcast forty
// minutes old, and it climbed from there looking entirely plausible.
//
// This drives the real `startedFor` on the real service against the real store,
// because the bug lives in the handover between them: a pure test of either
// half passes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, test } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

tempDataDir("stage-utility-resi-", { home: true });

const { resiService } = await import("./resi-service.js");
const { streamStartStore } = await import("./stream-start-store.js");

/** The private method under test, and the private flag that gates it. */
type Inner = {
  startedFor(live: { uuid: string; status?: string | null }[]): string | null;
  sawOffAir: boolean;
  connect(): Promise<void>;
};
const inner = resiService as unknown as Inner;

/** Resolves once stream-starts.json holds `start` for Resi; fails, saying what it holds, if that does not happen. */
async function persistedStart(start: string): Promise<void> {
  const { getUserDataPath } = await import("./app-paths.js");
  const file = path.join(getUserDataPath(), "stream-starts.json");
  let held = "(no file)";
  for (let waited = 0; waited < 3000; waited += 10) {
    try {
      held = readFileSync(file, "utf8");
      if ((JSON.parse(held) as Record<string, string>).resi === start) return;
    } catch {
      /* not written yet */
    }
    await sleep(10);
  }
  assert.fail(`the observed start never reached stream-starts.json, which holds ${held}`);
}

const LIVE = [{ uuid: "enc-1", status: "started" }];
const NONE: { uuid: string; status?: string | null }[] = [];

beforeEach(() => {
  streamStartStore._reset();
  inner.sawOffAir = false;
});

describe("a stream we did not see start", () => {
  test("has no start time, rather than one measured from now", () => {
    // The reported case exactly: the integration is configured mid-service and
    // its very first poll finds the encoder already streaming.
    assert.equal(
      inner.startedFor(LIVE),
      null,
      "claimed a start it cannot know — the wall would count up from 0:00 over an hour-old stream",
    );
  });

  test("and does not quietly acquire one on the next poll either", () => {
    inner.startedFor(LIVE);
    assert.equal(inner.startedFor(LIVE), null, "the second poll invented what the first refused to");
  });

  test("nor does it persist one for the next restart to believe", () => {
    inner.startedFor(LIVE);
    assert.equal(streamStartStore.known("resi"), null);
  });
});

describe("a stream we watched begin", () => {
  test("starts its clock at the moment it went live", () => {
    const before = Date.now();
    inner.startedFor(NONE); // reachable, off air — this is the sighting that counts
    const started = inner.startedFor(LIVE);
    assert.ok(started, "watched it go live and still reported no start");
    const t = Date.parse(started);
    assert.ok(t >= before && t <= Date.now(), `start ${started} is not the moment of the transition`);
  });

  test("and holds it steady while the stream runs", () => {
    inner.startedFor(NONE);
    const first = inner.startedFor(LIVE);
    assert.equal(inner.startedFor(LIVE), first, "the clock restarted mid-stream");
  });

  test("which survives a restart, since that is when somebody is watching", async () => {
    inner.startedFor(NONE);
    const first = inner.startedFor(LIVE);
    assert.ok(first, "watched the stream go live and still got no start");
    // The save is not awaited by the poll, so wait for it to land on disk.
    await persistedStart(first);
    // A restart: everything in memory goes, and the start is read back from the file.
    streamStartStore._reset();
    assert.equal(streamStartStore.known("resi"), null, "the restart left the start in memory, so this proves nothing about the file");
    await streamStartStore.init();
    inner.sawOffAir = false;
    assert.equal(inner.startedFor(LIVE), first, "a restart mid-service reset the number on the wall");
  });

  test("and is forgotten when the stream ends, so the next one times itself", () => {
    inner.startedFor(NONE);
    const first = inner.startedFor(LIVE);
    assert.ok(first, "watched the first stream go live and still got no start");
    inner.startedFor(NONE);
    assert.equal(streamStartStore.known("resi"), null, "the ended stream's start outlived it");
    const second = inner.startedFor(LIVE);
    assert.ok(second, "the second stream got no start despite being watched from off air");
    // Not `notEqual`: two starts a few microseconds apart stamp the same
    // millisecond, so that assertion failed on correct code. The claim that
    // matters is that the second start is timed fresh rather than inherited,
    // and the cleared store above is what actually proves it.
    assert.ok(Date.parse(second) >= Date.parse(first), "the second stream's clock predates it");
  });
});

describe("a start time Resi itself reports", () => {
  test("wins over anything we observed", () => {
    // It has never been seen to send one. If it ever does, it is the truth and
    // our own sighting is a guess — so this must not need a witnessed
    // transition to be believed.
    const real = "2026-08-23T14:00:00.000Z";
    assert.equal(inner.startedFor([{ uuid: "enc-1", status: "started", startedAt: real }] as never), real);
    assert.equal(streamStartStore.known("resi"), real, "a reported start must persist like an observed one");
  });
});

describe("an off-air sighting the integration did not keep watching", () => {
  const realFetch = globalThis.fetch;
  /** Resi never answers: configure() starts a poll, and nothing here may reach the network. */
  const silent = (async () => new Promise<Response>(() => {})) as typeof fetch;
  beforeEach(() => {
    globalThis.fetch = silent;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    resiService.stop();
  });

  test("does not time another account's stream", () => {
    resiService.configure("a@example.invalid", "pw");
    inner.startedFor(NONE);
    resiService.configure("b@example.invalid", "pw");
    assert.equal(inner.startedFor(LIVE), null, "account A's off-air sighting timed account B's stream from now");
  });

  test("does not survive a failed poll", async () => {
    resiService.configure("a@example.invalid", "pw");
    inner.startedFor(NONE);
    globalThis.fetch = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as typeof fetch;
    await inner.connect();
    assert.equal(inner.startedFor(LIVE), null, "a stream that began during an outage was timed from the reconnect");
  });

  test("does not survive the integration being switched off", () => {
    resiService.configure("a@example.invalid", "pw");
    inner.startedFor(NONE);
    resiService.stop();
    assert.equal(inner.startedFor(LIVE), null, "a stream that began while switched off was timed from the restart");
  });

  test("an account change forgets the old account's stored start, and the first configure keeps it", () => {
    resiService.configure("", "");
    streamStartStore.remember("resi", "2026-08-23T14:00:00.000Z");
    resiService.configure("a@example.invalid", "pw");
    assert.equal(streamStartStore.known("resi"), "2026-08-23T14:00:00.000Z", "the configure at boot wiped the start of a stream still running");
    resiService.configure("b@example.invalid", "pw");
    assert.equal(streamStartStore.known("resi"), null, "account A's stream start was kept for account B");
  });
});

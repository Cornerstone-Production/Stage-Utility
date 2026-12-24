// A PVP clip whose time has stopped while PVP reports it running, through the
// real path: the stand-in workspace through the real fetchWorkspace and
// emitFresh, every frame the server broadcasts, and the countdown widget drawn
// with what a display holds — the last frame, and the last second's tick of
// useServerNow (a frame is drawn with that tick, not with its own stamp).
//
// The server still re-anchors such a clip and sends it on every poll, as on
// beta; what keeps the tile steady is the widget holding a `held` layer.

import { strict as assert } from "node:assert";
import { describe, test, type TestContext } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { addBroadcastListener } from "@main/services/broadcaster";
import { PvpService } from "@main/services/pvp-service";
import type { PvpLayerDTO, PvpStatusDTO } from "@main/types/pvp";
import { PvpNowObject, type PvpNowConfig } from "./pvp-now";

const COUNTDOWN = {
  type: "pvp-now", layerName: "Graphics", showProgress: false, showNextCue: false, nowLabel: "cue",
  countStills: false, stillHoldSec: null, layout: "countdown",
} as PvpNowConfig;

let frames: PvpStatusDTO[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "pvp:status") frames.push(payload as PvpStatusDTO);
});

const workspace = (elapsed: number, remaining = 180 - elapsed): string => JSON.stringify({
  data: [{
    transportState: {
      isPlaying: true, isScrubbing: false, playbackRate: 1, timeElapsed: elapsed, timeRemaining: remaining,
      playingItem: { name: "VIDEO CUE", uuid: "cue-1" },
      playingMedia: { name: "video.mp4", uuid: "m-1" },
      layer: { name: "Graphics", uuid: "L1", isHidden: false, isMuted: false, opacity: 1 },
    },
  }],
});

/**
 * `body(ms)` is what PVP answers at `ms`, read every 1.04 s for `endMs`, with a
 * tick every whole second; what the tile read at each, in order.
 */
async function tile(
  t: TestContext,
  body: (ms: number) => string,
  endMs = 65_000,
  layerNames: readonly string[] = ["Graphics"],
  seen?: { logs: string[]; last: PvpStatusDTO | null },
): Promise<{ atSec: number; text: string }[]> {
  const T0 = Date.parse("2026-12-20T15:30:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(console, "log", (...a: unknown[]) => seen?.logs.push(a.join(" ")));
  frames = [];
  const svc = new PvpService();
  const read = svc as unknown as {
    emitFresh: (l: PvpLayerDTO[], at: number) => void;
    fetchWorkspace: (target: object) => Promise<PvpLayerDTO[]>;
  };
  const realFetch = globalThis.fetch;
  const events: { at: number; frame?: PvpStatusDTO }[] = [];
  try {
    for (let ms = 0; ms <= endMs; ms += 1040) {
      t.mock.timers.setTime(T0 + ms);
      globalThis.fetch = (async () =>
        new Response(body(ms), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
      const before = frames.length;
      read.emitFresh(await read.fetchWorkspace({ host: "pvp.invalid", port: 1, https: false, token: null }), Date.now());
      for (const f of frames.slice(before)) events.push({ at: ms + 20, frame: f });
    }
  } finally {
    globalThis.fetch = realFetch;
    if (seen) seen.last = svc.getLatest();
    svc.stop();
  }
  for (let ms = 1003; ms <= endMs; ms += 1000) events.push({ at: ms });
  events.sort((a, b) => a.at - b.at);
  let status: PvpStatusDTO | null = null;
  let now = T0;
  const out: { atSec: number; text: string }[] = [];
  for (const e of events) {
    if (e.frame) status = e.frame;
    else now = T0 + e.at;
    if (!status) continue;
    const texts = layerNames.map((layerName) => {
      const html = renderToStaticMarkup(<PvpNowObject config={{ ...COUNTDOWN, layerName }} status={status} now={now} />);
      return /data-pvp-countdown-value[^>]*>([^<]*)</.exec(html)?.[1] ?? "?";
    });
    out.push({ atSec: e.at / 1000, text: texts.join(" | ") });
  }
  return out;
}

describe("a held PVP clip's countdown, with a frame on every poll", () => {
  test("THE GUARD: 1.2 s left and frozen, the tile reads one value once the hold is recognised", async (t) => {
    const reads = await tile(t, () => workspace(178.8));
    const after = reads.filter((r) => r.atSec >= 6);
    assert.deepEqual([...new Set(after.map((r) => r.text))], ["0:01"], `the tile flipped: ${JSON.stringify(after.slice(0, 8))}`);
    // Before the hold is recognised (the first ~5 s) it still flips: the cost of the anti-flap span.
    const before = reads.filter((r) => r.atSec < 6).map((r) => r.text);
    assert.ok(before.includes("0:00") && before.includes("0:01"));
  });

  test("0.04 s left and frozen (a last frame held), the tile reads 0:00 throughout", async (t) => {
    const reads = await tile(t, () => workspace(179.96));
    assert.deepEqual([...new Set(reads.map((r) => r.text))], ["0:00"]);
  });

  /** The first tick at or after `fromSec` from which every tick counts down a second at a time. */
  const countingFrom = (reads: { atSec: number; text: string }[], fromSec: number): number => {
    const ticks = reads.filter((r) => r.atSec >= fromSec && Number.isInteger(Math.round(r.atSec * 1000) / 1000 - 0.003));
    const secs = ticks.map((r) => Number(r.text.split(":")[0]) * 60 + Number(r.text.split(":")[1]));
    for (let i = 0; i < secs.length - 3; i++) {
      if (secs.slice(i, i + 4).every((v, k, a) => k === 0 || a[k - 1] - v === 1)) return ticks[i].atSec;
    }
    return Number.POSITIVE_INFINITY;
  };

  test("THE GUARD: a clip that stalls at 20 s and then plays again counts down again within a tick of the resume", async (t) => {
    // Stalled from 10 s to 20 s of the read clock, playing again from 20 s.
    const reads = await tile(t, (ms) => workspace(ms < 10_000 ? 10 + ms / 1000 : ms < 20_000 ? 20 : 20 + (ms - 19_700) / 1000), 40_000);
    const at = countingFrom(reads, 20);
    assert.ok(at <= 22.1, `the tile was still frozen ${(at - 20).toFixed(1)} s after the clip resumed: ${JSON.stringify(reads.filter((r) => r.atSec >= 19 && r.atSec <= 36).map((r) => r.text))}`);
  });

  test("THE GUARD: a clip that sits at 0 while it loads and then plays counts down within a tick of it starting", async (t) => {
    const reads = await tile(t, (ms) => workspace(ms < 8000 ? 0 : (ms - 7500) / 1000), 40_000);
    const at = countingFrom(reads, 8);
    assert.ok(at <= 10.1, `the tile was still frozen ${(at - 8).toFixed(1)} s after the clip started: ${JSON.stringify(reads.filter((r) => r.atSec >= 7 && r.atSec <= 24).map((r) => r.text))}`);
  });

  // Values captured from a real ProVideoPlayer on 24 Dec 2026: a finished clip
  // reported as video at rate 1, its elapsed identical on every read, a few
  // hundredths short of its end.
  const captured = (layers: { name: string; uuid: string; media: string; elapsed: number; duration: number }[]): string =>
    JSON.stringify({
      data: layers.map((l) => ({
        transportState: {
          isPlaying: true, isScrubbing: false, playbackRate: 1,
          timeElapsed: l.elapsed, timeRemaining: l.duration - l.elapsed,
          playingItem: { name: `CUE ${l.uuid}`, uuid: `cue-${l.uuid}` },
          playingMedia: { name: l.media, uuid: `m-${l.uuid}` },
          layer: { name: l.name, uuid: l.uuid, isHidden: false, isMuted: false, opacity: 1 },
        },
      })),
    });
  const A = { name: "Layer A", uuid: "LA", media: "clip-a.mov", elapsed: 169.12729166666665, duration: 169.16899999999998 };
  const B = { name: "Layer B", uuid: "LB", media: "clip-b.mov", elapsed: 7.9746, duration: 8.008 };

  test("CAPTURED: a finished clip 0.0417 s from its end reads 0:00 every second, before the hold and after", async (t) => {
    const reads = await tile(t, () => captured([A]), 65_000, ["Layer A"]);
    // A tick a second for 65 s, and every frame between them: never 0:01.
    // Before the hold is recognised (about 5 s) the floor keeps a frame drawn
    // with an earlier tick at 0.0417 s; after it, the hold does. Either alone
    // holds this capture at 0:00; with neither, it reads 0:01 on frames.
    assert.deepEqual([...new Set(reads.map((r) => r.text))], ["0:00"]);
    assert.ok(reads.length > 120, "too few readings to prove anything");
  });

  test("CAPTURED: two clips held at once are held, said and steadied each on its own", async (t) => {
    const seen = { logs: [] as string[], last: null as PvpStatusDTO | null };
    const reads = await tile(t, () => captured([A, B]), 65_000, ["Layer A", "Layer B"], seen);
    assert.deepEqual([...new Set(reads.map((r) => r.text))], ["0:00 | 0:00"]);
    assert.deepEqual(seen.last?.layers.map((l) => [l.name, l.held]), [["Layer A", true], ["Layer B", true]]);
    const held = seen.logs.filter((l) => l.startsWith("[pvp] layer"));
    // Each once, across 65 s of reads.
    assert.deepEqual(held.map((l) => l.split(" held,")[0]).sort(), [
      '[pvp] layer "Layer A": clip-a.mov',
      '[pvp] layer "Layer B": clip-b.mov',
    ]);

    // Independent: B plays on from read 30 while A stays where it is.
    const later = { logs: [] as string[], last: null as PvpStatusDTO | null };
    t.mock.timers.reset();
    await tile(t, (ms) => captured([A, ms < 31_000 ? B : { ...B, elapsed: 0.01 + (ms - 31_000) / 1000 }]), 40_000, ["Layer A"], later);
    assert.deepEqual(later.last?.layers.map((l) => [l.name, l.held]), [["Layer A", true], ["Layer B", false]]);
    assert.deepEqual(later.logs.filter((l) => l.includes("no longer held")), ['[pvp] layer "Layer B" is no longer held']);
  });
});

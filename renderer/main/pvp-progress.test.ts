import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { computePvpProgress, computeStillProgress, stillOnScreenSec } from "./pvp-progress.js";
import type { PvpClip } from "./pvp-clip-clock.js";
import type { PvpLayerDTO } from "@main/types/pvp";

const layer = (over: Partial<PvpLayerDTO> = {}): PvpLayerDTO => ({
  uuid: "l1", name: "Graphics", index: 0, state: "video",
  mediaName: "loop_a.mp4", mediaUuid: "m1", lastCueName: "MAIN GRAPHIC", lastCueUuid: "c1", nextCueName: null,
  mediaSinceAt: null,
  hidden: false, muted: false, opacity: 1, playbackRate: 1,
  anchorElapsedSec: 10, durationSec: 20,
  ...over,
});

const T = "2026-08-30T12:00:00.000Z";
const AT = Date.parse(T);

const left = (remainingSec: number): PvpClip => ({ remainingSec, stale: null });

describe("computePvpProgress", () => {
  test("the time left is the clip's own, and the rest follows from the length", () => {
    assert.deepEqual(computePvpProgress(layer(), left(5)), { elapsedSec: 15, remainingSec: 5, durationSec: 20, fraction: 0.75 });
  });

  test("a time outside the clip is held to its ends", () => {
    assert.equal(computePvpProgress(layer(), left(25))?.fraction, 0);
    assert.equal(computePvpProgress(layer(), left(-1))?.remainingSec, 0);
  });

  test("nothing to time yields no progress: no length, a length of zero, or no time yet", () => {
    assert.equal(computePvpProgress(layer({ state: "still", durationSec: null }), left(0)), null);
    assert.equal(computePvpProgress(layer({ durationSec: 0 }), left(0)), null);
    assert.equal(computePvpProgress(layer({ durationSec: -5 }), left(0)), null);
    assert.equal(computePvpProgress(layer(), undefined), null);
  });
});

const STILL_SINCE = "2026-08-30T11:59:40.000Z"; // 20s before T/AT
const still = (over: Partial<PvpLayerDTO> = {}) =>
  layer({ state: "still", playbackRate: 0, anchorElapsedSec: 0, durationSec: null, mediaSinceAt: STILL_SINCE, ...over });

describe("stillOnScreenSec", () => {
  test("a still with a known arrival counts up from it", () => {
    assert.equal(stillOnScreenSec(still(), AT), 20);
    assert.equal(stillOnScreenSec(still(), AT + 5000), 25);
  });

  test("null for anything that is not a still", () => {
    assert.equal(stillOnScreenSec(layer({ state: "video", mediaSinceAt: STILL_SINCE }), AT), null);
    assert.equal(stillOnScreenSec(layer({ state: "empty", mediaSinceAt: null }), AT), null);
  });

  test("null when PVP has not told us an arrival time yet", () => {
    assert.equal(stillOnScreenSec(still({ mediaSinceAt: null }), AT), null);
  });
});

describe("computeStillProgress", () => {
  test("a hold from the PVP integration card counts a still down", () => {
    const p = computeStillProgress(still(), AT, 20);
    assert.ok(p);
    assert.equal(p.elapsedSec, 20);
    assert.equal(p.remainingSec, 0);
    assert.equal(p.fraction, 1);
  });

  test("THE GUARD: a widget's own hold overrides the card default, not the other way round", () => {
    // The rule this whole feature turns on: the same still is 20s into a
    // 20-second card default (nothing left) and 5s into a 30-second widget
    // override (25s left) — the two holds cannot agree on the answer, so this
    // fails if the widget's own number is ever ignored in favour of the card's.
    const halfway = computeStillProgress(still(), AT, 30);
    assert.ok(halfway);
    assert.equal(halfway.remainingSec, 10);
    assert.notEqual(halfway.remainingSec, computeStillProgress(still(), AT, 20)?.remainingSec);
  });

  test("remaining clamps at 0 rather than going negative", () => {
    const p = computeStillProgress(still(), AT + 60_000, 20);
    assert.ok(p);
    assert.equal(p.remainingSec, 0);
    assert.equal(p.elapsedSec, 20);
    assert.equal(p.fraction, 1);
  });

  test("no hold configured (null or non-positive) yields no progress", () => {
    assert.equal(computeStillProgress(still(), AT, null), null);
    assert.equal(computeStillProgress(still(), AT, 0), null);
    assert.equal(computeStillProgress(still(), AT, -5), null);
  });

  test("no mediaSinceAt yields no progress, whatever the hold", () => {
    assert.equal(computeStillProgress(still({ mediaSinceAt: null }), AT, 20), null);
  });

  test("a video layer never gets a still's progress", () => {
    assert.equal(computeStillProgress(layer(), AT, 20), null);
  });
});

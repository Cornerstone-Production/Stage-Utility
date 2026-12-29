// The rule a PVP countdown follows, on a page timer the test drives.
//
// Each scenario is a ProVideoPlayer whose position is a function of time, read once
// a second. The clock is drawn ten times a second, so a value that was only on
// screen between two readings is seen too.

import { strict as assert } from "node:assert";
import { describe, test } from "node:test";

import { PVP_OFFLINE, PVP_READ_MS, type PvpLayerDTO, type PvpStatusDTO } from "@main/types/pvp";
import { PvpClipClock, stillKnown, type PvpClip } from "./pvp-clip-clock.js";

interface Position {
  remainingSec: number;
  durationSec?: number;
  rate?: number;
  media?: string;
}

const layer = (p: Position, uuid = "l1"): PvpLayerDTO => ({
  uuid, name: "Graphics", index: 0, state: "video",
  mediaName: "clip.mov", mediaUuid: p.media ?? "m1", lastCueName: null, lastCueUuid: null, nextCueName: null,
  mediaSinceAt: null, hidden: false, muted: false, opacity: 1, playbackRate: p.rate ?? 1,
  anchorElapsedSec: (p.durationSec ?? 180) - p.remainingSec, durationSec: p.durationSec ?? 180,
});
const status = (...layers: PvpLayerDTO[]): PvpStatusDTO => ({ connected: true, layers, sampledAt: null, imageDurationSec: null });

interface Shown extends PvpClip {
  atMs: number;
}

/** What is on screen every 100 ms, reading `at(ms)` every `everyMs`. A change of
 *  media or rate arrives as a status, as the server sends it, and the rest as times. */
function play(at: (ms: number) => Position, endMs: number, { everyMs = PVP_READ_MS, delayMs = 0 } = {}): Shown[] {
  const clock = new PvpClipClock(delayMs);
  const out: Shown[] = [];
  let last = "";
  for (let ms = 0; ms <= endMs; ms += 100) {
    if (ms % everyMs === 0) {
      const p = at(ms);
      const key = `${p.media} ${p.rate}`;
      if (key === last) clock.noteTime({ layers: [{ uuid: "l1", remainingSec: p.remainingSec }] }, ms);
      else clock.noteStatus(status(layer(p)), ms);
      last = key;
    }
    out.push({ atMs: ms, ...clock.view(ms)!.clips.get("l1")! });
  }
  return out;
}

const digits = (s: readonly Shown[]): number[] => [...new Set(s.map((r) => Math.round(r.remainingSec)))];

/** Every reading from `fromMs` on is within `sec` of ProVideoPlayer's own time. */
function within(sec: number, s: readonly Shown[], at: (ms: number) => Position, fromMs = 0): void {
  for (const r of s.filter((x) => x.atMs >= fromMs)) {
    const real = at(r.atMs).remainingSec;
    assert.ok(Math.abs(r.remainingSec - real) <= sec, `at ${r.atMs} ms it read ${r.remainingSec}, and the clip had ${real}`);
  }
}

describe("a clip that ProVideoPlayer calls playing while its time stands still", () => {
  // The first two were captured from a real ProVideoPlayer: finished clips held on their last frame.
  for (const [name, remainingSec, digit] of [
    ["a 169 s clip held 0.04 s from its end", 169.16899999999998 - 169.12729166666665, 0],
    ["an 8 s clip held 0.03 s from its end", 8.008 - 7.9746, 0],
    ["a clip frozen with 1.2 s left", 1.2, 1],
    ["a clip loaded and not started", 180, 180],
  ] as const) {
    test(`${name} reads one value and never another`, () => {
      const s = play(() => ({ remainingSec }), 65_000);
      assert.deepEqual(digits(s), [digit]);
      assert.ok(s.every((r) => r.stale === null), "it is still being read, so it is not stale");
    });
  }

  test("a stall mid-clip holds, and the count goes on when it does", () => {
    const at = (ms: number) => ({ remainingSec: 160 - Math.min(ms, 10_000) / 1000 - Math.max(0, ms - 20_000) / 1000 });
    const s = play(at, 40_000);
    within(1, s, at);
    const during = s.filter((r) => r.atMs >= 11_000 && r.atMs < 20_000);
    assert.equal(digits(during).length, 1, "it changed while the clip stood still");
  });

  test("a clip that sits at its start while it loads counts from when it starts", () => {
    const at = (ms: number) => ({ remainingSec: 180 - Math.max(0, ms - 7500) / 1000 });
    within(1, play(at, 30_000), at);
  });
});

describe("a clip that is moving", () => {
  const rolling = (ms: number) => ({ remainingSec: Math.max(0, 60 - ms / 1000) });

  test("counts between readings, so each second is shown for a second", () => {
    const s = play(rolling, 30_000);
    within(0.001, s, rolling, 1000);
    assert.equal(digits(s).length, 31);
  });

  test("polling, with a reading every 2 s, it is within 2 s", () => {
    within(2, play(rolling, 30_000, { everyMs: 2000, delayMs: 2000 }), rolling);
  });

  test("two readings collected at once leave the later one", () => {
    const clock = new PvpClipClock(2000);
    clock.noteStatus(status(layer({ remainingSec: 60 })), 0);
    clock.noteTime({ layers: [{ uuid: "l1", remainingSec: 59 }] }, 2000);
    clock.noteTime({ layers: [{ uuid: "l1", remainingSec: 58 }] }, 2000);
    assert.equal(clock.view(2000)!.clips.get("l1")!.remainingSec, 58);
    assert.equal(clock.view(3000)!.clips.get("l1")!.remainingSec, 57);
  });

  test("half speed counts at half speed", () => {
    const at = (ms: number) => ({ remainingSec: 60 - ms / 2000, rate: 0.5 });
    within(0.001, play(at, 30_000), at, 1000);
  });

  // Each is followed on the reading that shows it, and never less than 2 s later.
  for (const [name, at] of [
    ["a seek back 15 s", (ms: number) => ({ remainingSec: ms < 10_300 ? 60 - ms / 1000 : 75 - ms / 1000 })],
    ["a seek on 15 s", (ms: number) => ({ remainingSec: ms < 10_300 ? 60 - ms / 1000 : 45 - ms / 1000 })],
    ["a loop", (ms: number) => ({ remainingSec: 8 - ((ms / 1000) % 8), durationSec: 8 })],
    ["a pause", (ms: number) => ({ remainingSec: 60 - Math.min(ms, 10_300) / 1000, rate: ms < 10_300 ? 1 : 0 })],
    ["a new clip", (ms: number) => (ms < 10_300 ? { remainingSec: 20 - ms / 1000 } : { remainingSec: 130 - ms / 1000, media: "m2" })],
  ] as const satisfies readonly (readonly [string, (ms: number) => Position])[]) {
    test(`${name} is on screen within 2 s`, () => {
      const s = play(at, 24_000);
      // Off by more than a second only for the gap before the reading that shows it.
      const off = s.filter((r) => Math.abs(r.remainingSec - at(r.atMs).remainingSec) > 1).map((r) => r.atMs);
      let run = 0;
      for (const [i, ms] of off.entries()) {
        run = i > 0 && ms - off[i - 1] === 100 ? run + 100 : 100;
        assert.ok(run < 2000, `wrong for ${run} ms, up to ${ms}`);
      }
    });
  }

  test("a paused clip shows the time it paused at, however far the count had run on", () => {
    const clock = new PvpClipClock(2000);
    clock.noteStatus(status(layer({ remainingSec: 60 })), 0);
    clock.noteStatus(status(layer({ remainingSec: 58 })), 2000);
    assert.equal(clock.view(4000)!.clips.get("l1")!.remainingSec, 56);
    clock.noteStatus(status(layer({ remainingSec: 57.8, rate: 0 })), 4000);
    assert.equal(clock.view(4000)!.clips.get("l1")!.remainingSec, 57.8);
  });

  test("a new clip a second longer than what the last had left is shown at its own time", () => {
    const clock = new PvpClipClock();
    clock.noteStatus(status(layer({ remainingSec: 10 })), 0);
    clock.noteStatus(status(layer({ remainingSec: 9 })), 1000);
    clock.noteStatus(status(layer({ remainingSec: 9, media: "m2" })), 2000);
    assert.equal(clock.view(2000)!.clips.get("l1")!.remainingSec, 9);
  });

  test("THE GUARD: a reading a little above the screen never puts the number back up", () => {
    // ProVideoPlayer's reads jitter: every other one lands late, so its time is 0.2 s behind the count.
    const at = (ms: number) => ({ remainingSec: 60 - ms / 1000 + (Math.round(ms / 1000) % 2 ? 0.2 : 0) });
    const s = play(at, 30_000);
    for (let i = 1; i < s.length; i++) {
      assert.ok(s[i].remainingSec <= s[i - 1].remainingSec, `${s[i - 1].remainingSec} went up to ${s[i].remainingSec} at ${s[i].atMs} ms`);
    }
  });
});

describe("when readings stop", () => {
  const at = (ms: number) => ({ remainingSec: 60 - ms / 1000 });
  const clockAt = (ms: number, over: Partial<Position> = {}): PvpClipClock => {
    const clock = new PvpClipClock();
    for (let t = 0; t <= ms; t += 1000) clock.noteStatus(status(layer({ ...at(t), ...over })), t);
    return clock;
  };

  test("no update from the server: it counts one gap, holds, and is stale after 6 s", () => {
    const clock = clockAt(10_000);
    const clip = (ms: number) => clock.view(ms)!.clips.get("l1")!;
    assert.deepEqual(clip(11_000), { remainingSec: 49, stale: null });
    assert.deepEqual(clip(15_999), { remainingSec: 49, stale: null });
    assert.deepEqual(clip(16_000), { remainingSec: 49, stale: "server" });
    assert.deepEqual(clip(600_000), { remainingSec: 49, stale: "server" });
    clock.noteTime({ layers: [{ uuid: "l1", remainingSec: 30 }] }, 600_000);
    assert.deepEqual(clip(600_000), { remainingSec: 30, stale: null });
  });

  test("on the polling transport a page waits out the 2 s a frame may be held before it calls it stale", () => {
    const clock = new PvpClipClock(2000);
    clock.noteStatus(status(layer({ remainingSec: 60 })), 0);
    assert.equal(clock.view(7999)!.clips.get("l1")!.stale, null);
    assert.equal(clock.view(8000)!.clips.get("l1")!.stale, "server");
  });

  test("ProVideoPlayer down: held and stale until the clip would have ended, then gone", () => {
    const clock = clockAt(10_000);
    clock.noteStatus(PVP_OFFLINE, 10_000);
    // A repeated offline frame starts nothing again.
    clock.noteStatus(PVP_OFFLINE, 40_000);
    const during = clock.view(59_999)!;
    assert.deepEqual(during.clips.get("l1"), { remainingSec: 50, stale: "pvp" });
    assert.equal(stillKnown(during, layer(at(0))), true);
    assert.equal(stillKnown(during, layer(at(0), "a still's layer")), false);
    assert.equal(clock.nextChangeAt(10_000), 60_000);
    const after = clock.view(60_000)!;
    assert.equal(after.clips.size, 0);
    assert.deepEqual(after.layers, []);
  });

  test("a paused clip is not held, and never goes stale", () => {
    const clock = clockAt(3000, { rate: 0, remainingSec: 20 });
    assert.deepEqual(clock.view(600_000)!.clips.get("l1"), { remainingSec: 20, stale: null });
    assert.equal(clock.nextChangeAt(3000), null);
    clock.noteStatus(PVP_OFFLINE, 4000);
    assert.equal(clock.view(4000)!.clips.size, 0);
  });

  test("the next change is the next digit while it counts, then the moment it is stale", () => {
    const clock = clockAt(10_000);
    assert.equal(clock.nextChangeAt(10_000), 10_500);
    assert.equal(clock.nextChangeAt(10_500), 16_000);
    assert.equal(clock.nextChangeAt(16_000), null);
  });
});

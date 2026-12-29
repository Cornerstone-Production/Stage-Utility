// A PVP countdown from ProVideoPlayer's answer to the digits on the wall, through the
// real path: the stand-in workspace through the real fetchWorkspace and emitFresh,
// every frame the server broadcasts to a page showing a countdown, the page's own
// clock, and the widget.

import { strict as assert } from "node:assert";
import { describe, test, type TestContext } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { addBroadcastListener, setNamedSubscriberCheck } from "@main/services/broadcaster";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { PvpService } from "@main/services/pvp-service";
import { PVP_READ_MS, PVP_TIME_CHANNEL, type PvpLayerDTO, type PvpStatusDTO, type PvpTimeDTO } from "@main/types/pvp";
import { PvpClipClock } from "./pvp-clip-clock";
import { PvpNowObject, type PvpNowConfig } from "./pvp-now";

const COUNTDOWN = {
  type: "pvp-now", layerName: "Layer A", showProgress: false, showNextCue: false, nowLabel: "cue",
  countStills: false, stillHoldSec: null, layout: "countdown",
} as PvpNowConfig;

// Values captured from a real ProVideoPlayer on 24 Dec 2026: a finished clip is
// reported as playing at rate 1, a few hundredths short of its end, its elapsed
// identical on every read.
const A = { name: "Layer A", elapsed: 169.12729166666665, duration: 169.16899999999998 };
const B = { name: "Layer B", elapsed: 7.9746, duration: 8.008 };

const workspace = (layers: (typeof A)[]) =>
  ({
    data: layers.map((l) => ({
      transportState: {
        isPlaying: true, isScrubbing: false, playbackRate: 1,
        timeElapsed: l.elapsed, timeRemaining: l.duration - l.elapsed,
        playingItem: { name: `Cue on ${l.name}`, uuid: `cue ${l.name}` },
        playingMedia: { name: `clip on ${l.name}.mov`, uuid: `media ${l.name}` },
        layer: { name: l.name, uuid: l.name, isHidden: false, isMuted: false, opacity: 1 },
      },
    })),
  });

type Frame = { channel: string; payload: unknown };
let frames: Frame[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "pvp:status" || channel === PVP_TIME_CHANNEL) frames.push({ channel, payload });
});

/** What each layer's tile read four times a second, with `layersAt(ms)` read every 1.04 s. */
async function tiles(
  t: TestContext,
  layersAt: (ms: number) => (typeof A)[],
  endMs = 65_000,
): Promise<{ frames: Frame[]; reads: { atMs: number; text: string }[] }> {
  const T0 = Date.parse("2026-12-20T15:30:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  setNamedSubscriberCheck((channel) => channel === PVP_TIME_CHANNEL);
  let atMs = 0;
  fakeNetwork({ "GET http://pvp.invalid:1/api/0/transportState/workspace": () => workspace(layersAt(atMs)) }, t);
  const svc = new PvpService();
  const read = svc as unknown as {
    emitFresh: (l: PvpLayerDTO[], at: number) => void;
    fetchWorkspace: (target: object) => Promise<PvpLayerDTO[]>;
  };
  const clock = new PvpClipClock(PVP_READ_MS);
  const sent: Frame[] = [];
  const reads: { atMs: number; text: string }[] = [];
  try {
    for (; atMs <= endMs; atMs += 1040) {
      t.mock.timers.setTime(T0 + atMs);
      frames = [];
      read.emitFresh(await read.fetchWorkspace({ host: "pvp.invalid", port: 1, https: false, token: null }), Date.now());
      for (const f of frames) {
        if (f.channel === "pvp:status") clock.noteStatus(f.payload as PvpStatusDTO, atMs);
        else clock.noteTime(f.payload as PvpTimeDTO, atMs);
      }
      sent.push(...frames);
      for (let ms = atMs; ms < atMs + 1040; ms += 260) {
        const text = layersAt(atMs).map((l) => {
          const html = renderToStaticMarkup(
            <PvpNowObject config={{ ...COUNTDOWN, layerName: l.name }} view={clock.view(ms)} now={T0 + ms} />,
          );
          return /data-pvp-countdown-value[^>]*>([^<]*)</.exec(html)?.[1] ?? "?";
        });
        reads.push({ atMs: ms, text: text.join(" | ") });
      }
    }
  } finally {
    svc.stop();
    setNamedSubscriberCheck(() => false);
  }
  return { frames: sent, reads };
}

const shown = (reads: { text: string }[]): string[] => [...new Set(reads.map((r) => r.text))];

describe("a PVP countdown, with a time on every read", () => {
  test("THE GUARD: two finished clips held on their last frame each read 0:00 for as long as they are held", async (t) => {
    const { frames: sent, reads } = await tiles(t, () => [A, B]);
    assert.ok(sent.length > 60, `only ${sent.length} frames: too few to prove anything`);
    assert.deepEqual(shown(reads), ["0:00 | 0:00"]);
  });

  test("a clip frozen with 1.2 s left reads one value", async (t) => {
    const { reads } = await tiles(t, () => [{ ...A, elapsed: 178.8, duration: 180 }]);
    assert.deepEqual(shown(reads), ["0:01"]);
  });

  for (const [name, elapsedAt] of [
    ["stalls from 10 s to 20 s and plays again", (ms: number) => Math.min(ms, 10_000) / 1000 + Math.max(0, ms - 20_000) / 1000],
    ["sits at its start for 8 s while it loads, and plays", (ms: number) => Math.max(0, ms - 8000) / 1000],
  ] as const) {
    test(`a clip that ${name} is never more than a second and a digit out`, async (t) => {
      const { reads } = await tiles(t, (ms) => [{ ...A, elapsed: elapsedAt(ms), duration: 180 }], 40_000);
      for (const r of reads) {
        const [min, sec] = r.text.split(":").map(Number);
        const real = 180 - elapsedAt(r.atMs);
        assert.ok(Math.abs(min * 60 + sec - real) <= 1.6, `at ${r.atMs} ms the tile read ${r.text} and the clip had ${real.toFixed(1)} s`);
      }
    });
  }
});

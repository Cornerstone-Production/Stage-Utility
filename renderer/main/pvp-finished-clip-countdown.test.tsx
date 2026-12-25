// A finished PVP clip sitting on its last frame, through the real path: the
// stand-in workspace through the real fetchWorkspace and emitFresh, every frame
// the server broadcasts, and the countdown widget drawn with what a display
// holds — the last frame, and the last second's tick of useServerNow (a frame
// is drawn with that tick, which is earlier than the frame's own stamp).

import { strict as assert } from "node:assert";
import { describe, test, type TestContext } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { addBroadcastListener } from "@main/services/broadcaster";
import { PvpService } from "@main/services/pvp-service";
import type { PvpLayerDTO, PvpStatusDTO } from "@main/types/pvp";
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

const workspace = (layers: (typeof A)[]): string =>
  JSON.stringify({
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

let frames: PvpStatusDTO[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "pvp:status") frames.push(payload as PvpStatusDTO);
});

/** What each layer's tile read on every frame and every whole-second tick of 65 s, read every 1.04 s. */
async function tiles(t: TestContext, layers: (typeof A)[]): Promise<{ frames: number; read: string[] }> {
  const T0 = Date.parse("2026-12-20T15:30:00.000Z");
  const END_MS = 65_000;
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  t.mock.method(globalThis, "fetch", async () =>
    new Response(workspace(layers), { status: 200, headers: { "content-type": "application/json" } }));
  frames = [];
  const svc = new PvpService();
  const read = svc as unknown as {
    emitFresh: (l: PvpLayerDTO[], at: number) => void;
    fetchWorkspace: (target: object) => Promise<PvpLayerDTO[]>;
  };
  const events: { at: number; frame?: PvpStatusDTO }[] = [];
  try {
    for (let ms = 0; ms <= END_MS; ms += 1040) {
      t.mock.timers.setTime(T0 + ms);
      const before = frames.length;
      read.emitFresh(await read.fetchWorkspace({ host: "pvp.invalid", port: 1, https: false, token: null }), Date.now());
      for (const frame of frames.slice(before)) events.push({ at: ms + 20, frame });
    }
  } finally {
    svc.stop();
  }
  for (let ms = 1003; ms <= END_MS; ms += 1000) events.push({ at: ms });
  events.sort((a, b) => a.at - b.at);

  let status: PvpStatusDTO | null = null;
  let now = T0;
  const out: string[] = [];
  for (const e of events) {
    if (e.frame) status = e.frame;
    else now = T0 + e.at;
    if (!status) continue;
    out.push(
      layers
        .map((l) => {
          const html = renderToStaticMarkup(<PvpNowObject config={{ ...COUNTDOWN, layerName: l.name }} status={status} now={now} />);
          return /data-pvp-countdown-value[^>]*>([^<]*)</.exec(html)?.[1] ?? "?";
        })
        .join(" | "),
    );
  }
  return { frames: events.filter((e) => e.frame).length, read: out };
}

describe("a finished PVP clip's countdown, with a frame on every poll", () => {
  test("THE GUARD: 0.0417 s from its end, the tile reads 0:00 on every frame and every tick", async (t) => {
    const { frames: sent, read } = await tiles(t, [A]);
    // The server re-anchors a clip whose time has stopped and sends it on nearly every poll.
    assert.ok(sent > 50, `only ${sent} frames: too few to prove anything`);
    assert.deepEqual([...new Set(read)], ["0:00"]);
  });

  test("two finished clips at once each read 0:00", async (t) => {
    const { read } = await tiles(t, [A, B]);
    assert.deepEqual([...new Set(read)], ["0:00 | 0:00"]);
  });
});

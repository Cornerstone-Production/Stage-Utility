// The PVP countdown on `?transport=poll`, where a page collects what was sent every 2 s:
// it counts on its own for that long, not for the stream's 1 s. Its own file because
// api.ts reads the transport once, as it loads.

import { strict as assert } from "node:assert";
import { after, mock, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { PVP_TIME_CHANNEL } from "@main/types/pvp";
import { installDom, settle, unmountAndTeardown } from "../test-dom.js";

const teardown = installDom();
(globalThis as { location?: unknown }).location = { search: "?transport=poll" };

const clip = {
  uuid: "l1", name: "Graphics", index: 0, state: "video", mediaName: "clip.mov", mediaUuid: "m1",
  lastCueName: null, lastCueUuid: null, nextCueName: null, mediaSinceAt: null,
  hidden: false, muted: false, opacity: 1, playbackRate: 1, anchorElapsedSec: 120, durationSec: 180,
};
let seq = 0;
let frames: { channel: string; data: unknown }[] = [];
const polled = () => ({ seq: ++seq, resync: false, frames: frames.splice(0) });
fakeNetwork({
  "GET /api/pvp/status": { connected: true, layers: [clip], sampledAt: null, imageDurationSec: null },
  "GET /api/events/poll?cid": polled,
  "GET /api/events/poll?cid&since": polled,
});

// Before api.ts loads and for the whole file: its poll re-arms itself for ever.
mock.timers.enable({ apis: ["setTimeout"] });

const { render, cleanup, act } = await import("@testing-library/react");
const { usePvpView } = await import("./use-pvp-view.js");
const { PvpNowObject } = await import("./pvp-now.js");
const realNow = performance.now.bind(performance);
after(() => {
  performance.now = realNow;
  return unmountAndTeardown(cleanup, teardown);
});

function Tile(): React.ReactElement {
  return <PvpNowObject config={{ layout: "countdown" }} view={usePvpView()} now={0} />;
}

test("between two polls it counts for the whole 2 s, and then holds", async () => {
  let nowMs = 1000;
  performance.now = () => nowMs;
  const { container } = render(<Tile />);
  const digits = () => container.querySelector("[data-pvp-countdown-value]")?.textContent;
  await settle();
  const pass = async (ms: number) => {
    await act(async () => {
      for (let i = 0; i < ms / 100; i++) {
        nowMs += 100;
        mock.timers.tick(100);
      }
    });
    await settle();
  };
  assert.equal(digits(), "1:00");
  frames.push({ channel: PVP_TIME_CHANNEL, data: { layers: [{ uuid: "l1", remainingSec: 58 }] } });
  for (let i = 0; i < 40 && digits() !== "0:58"; i++) await pass(100);
  assert.equal(digits(), "0:58", "the polled time was never drawn");
  await pass(1900);
  assert.equal(digits(), "0:56");
  await pass(1000);
  assert.equal(digits(), "0:56");
});

// channel-levels.test.ts — how many channels the browser hands over, told from where Web
// Audio put a tone mixed in with them.

import { strict as assert } from "node:assert";
import { mock, test } from "node:test";

import { fakeNetwork } from "../../../main/services/fixtures/fake-network.js";
import { attachChannels, channelsHanded, EVERY_MS, SILENT_READS } from "./channel-levels.js";

const net = fakeNetwork({});

/** Where the spec's "speakers" up-mix puts a mono tone in a mix of `n`: read from three outputs. */
const mix = (n: number): boolean[] => {
  const at = n === 6 ? [2] : n === 2 || n === 4 ? [0, 1] : [0];
  return [0, 1, 2].map((i) => at.includes(i));
};
const handed = (n: number, declared: number) => channelsHanded(mix(n), mix(Math.max(n, 2)), mix(Math.max(n, 3)), declared);

test("each count with a layout of its own is told from the others", () => {
  assert.deepEqual([1, 2, 4, 6].map((n) => handed(n, 8)), [1, 2, 4, 6]);
});

test("a count with no layout is the one the stream declares, and unknown when that has one", () => {
  assert.deepEqual([3, 5, 7, 8, 16].map((n) => handed(n, n)), [3, 5, 7, 8, 16]);
  assert.equal(handed(8, 2), null);
  assert.equal(handed(5, 6), null);
});

test("before any sound flows the mixes read as nothing, and that is no count", () => {
  const none = [false, false, false];
  assert.equal(channelsHanded(none, none, none, 8), null);
});

test("a browser that will not hand the sound over leaves the picture playing, and says so", () => {
  const video = { muted: true } as HTMLVideoElement;
  const ctx = {
    createMediaElementSource: () => {
      throw new Error("InvalidStateError");
    },
  } as unknown as AudioContext;
  assert.equal(attachChannels(ctx, video, 8), null);
  assert.equal(video.muted, true, "unmuted with nowhere for the sound to go but the speakers");
  assert.deepEqual(net.logs.map((l) => l.message), ["the audio meters could not read a preview's sound (InvalidStateError)"]);
});

/** A graph whose every channel gives `level`, on a picture that is moving. */
function playing(level: number) {
  const node = () => ({ connect() {}, disconnect() {}, start() {} });
  const gives = { level };
  const ctx = {
    state: "running",
    sampleRate: 48_000,
    createMediaElementSource: node,
    createChannelSplitter: node,
    createGain: node,
    createBuffer: () => ({ getChannelData: () => new Float32Array(1) }),
    createBufferSource: node,
    createAnalyser: () => ({ getFloatTimeDomainData: (into: Float32Array) => into.fill(gives.level) }),
  };
  const video = { muted: true, paused: false, readyState: 4 };
  const levels = attachChannels(ctx as unknown as AudioContext, video as unknown as HTMLVideoElement, 2)!;
  return { ctx, video, gives, levels, reads: (n: number) => mock.timers.tick(n * EVERY_MS) };
}

test("nothing but zeros since it started is said, once there has been enough of it", (t) => {
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  const p = playing(0);
  p.reads(SILENT_READS - 1);
  assert.equal(p.levels.unheard(), null);
  p.reads(1);
  assert.equal(p.levels.unheard(), "silent");
  assert.equal(p.levels.handed(), null, "a browser that gave nothing was counted");
  // One sound settles it: a quiet moment later is a quiet moment.
  p.gives.level = 0.01;
  p.reads(1);
  p.gives.level = 0;
  p.reads(SILENT_READS * 2);
  assert.equal(p.levels.unheard(), null);
  p.levels.stop();
});

test("a suspended context, a stopped picture and one still loading are not silence", (t) => {
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  const p = playing(0);
  p.ctx.state = "suspended";
  p.reads(SILENT_READS * 2);
  assert.equal(p.levels.unheard(), "unread");
  p.ctx.state = "running";
  assert.equal(p.levels.unheard(), null, "zeros from a suspended context were counted");
  p.video.paused = true;
  p.reads(SILENT_READS * 2);
  p.video.paused = false;
  p.video.readyState = 2;
  p.reads(SILENT_READS * 2);
  assert.equal(p.levels.unheard(), null);
  p.video.readyState = 4;
  p.reads(SILENT_READS);
  assert.equal(p.levels.unheard(), "silent");
  p.levels.stop();
});

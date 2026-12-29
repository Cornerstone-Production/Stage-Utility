// channel-levels.test.ts — how many channels the browser hands over, told from where Web
// Audio put a tone mixed in with them.

import { strict as assert } from "node:assert";
import { test } from "node:test";

import { fakeNetwork } from "../../../main/services/fixtures/fake-network.js";
import { attachChannels, channelsHanded } from "./channel-levels.js";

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

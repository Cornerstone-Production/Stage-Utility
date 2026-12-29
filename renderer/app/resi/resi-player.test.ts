// resi-player.test.ts — which copy of a Resi stream a preview plays, and that it moves
// from DASH to HLS once and never back.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import { fakeNetwork } from "../../../main/services/fixtures/fake-network.js";
import { installDom, settle } from "../../test-dom.js";
import { FakeHls, installFakeHls } from "../../test-fixtures/fake-hls.js";
import { FakeShaka, installFakeShaka } from "../../test-fixtures/fake-shaka.js";
import { START_WITHIN_MS, startPreview, type PreviewPhase } from "./resi-player.js";

const teardown = installDom(undefined, { matchMedia: true });
const nodeAbortController = globalThis.AbortController;
// jsdom's listeners refuse a signal from Node's.
globalThis.AbortController = window.AbortController;
after(() => {
  globalThis.AbortController = nodeAbortController;
  teardown();
});

const AT = { dash: "https://media.example/a.mpd", hls: "https://media.example/a.m3u8" };

let undo: (() => void)[] = [];
const net = fakeNetwork({});
beforeEach(() => {
  net.requests.length = 0;
  undo = [installFakeHls(), installFakeShaka()];
  pointer(true);
});
afterEach(() => {
  mock.timers.reset();
  undo.forEach((u) => u());
});

/** A mouse, or nothing but a finger. */
function pointer(fine: boolean): void {
  window.matchMedia = ((query: string) => ({ matches: fine && query === "(any-pointer: fine)" })) as typeof window.matchMedia;
}
const said = () => net.logs.filter((l) => l.tag === "resi").map((l) => l.message);

function start(at = AT, play?: () => Promise<void>) {
  const video = document.createElement("video");
  if (play) video.play = play;
  const phases: string[] = [];
  const said = (p: PreviewPhase) => (p.phase === "playing" ? `playing ${p.copy}, ${p.carried()} channels` : p.phase);
  const stop = startPreview(video, at, { name: "Slate", channels: 8, onPhase: (p) => phases.push(said(p)) });
  return { stop, shown: () => phases, picture: () => video.dispatchEvent(new window.Event("playing")), broken: () => video.dispatchEvent(new window.Event("error")) };
}

test("a computer plays the DASH copy with every channel, and never makes the other player", async () => {
  const p = start();
  await settle();
  p.picture();
  assert.deepEqual(p.shown(), ["starting", "playing dash, 8 channels"]);
  assert.deepEqual(FakeShaka.players[0]!.calls, ["channels 8", `load ${AT.dash}`]);
  assert.equal(FakeHls.instances.length, 0);
  assert.deepEqual(said(), [], "an ordinary start was logged");
  p.stop();
});

test("a phone, and a stream with no DASH address, play the HLS copy and never download Shaka", async () => {
  for (const [fine, at] of [[false, AT], [true, { ...AT, dash: null }]] as const) {
    pointer(fine);
    const p = start(at as typeof AT);
    await settle();
    FakeHls.last!.audioTracks = [{ channels: "8" }];
    p.picture();
    assert.deepEqual(p.shown(), ["starting", "playing hls, 8 channels"]);
    assert.deepEqual(FakeHls.last!.calls, [`loadSource ${AT.hls}`, "attachMedia"]);
    assert.deepEqual(FakeHls.last!.config.audioPreference, { channels: "8" }, "the stereo copy could be chosen");
    p.stop();
  }
  assert.equal(FakeShaka.loads, 0);
  assert.deepEqual(said(), []);
});

test("DASH failing part way moves to HLS once, and HLS failing after it is the end", async () => {
  const p = start();
  await settle();
  p.picture();
  FakeShaka.players[0]!.raise(1002, 1);
  await settle();
  assert.equal(FakeHls.instances.length, 0, "an error Shaka recovers from by itself moved it");

  FakeShaka.players[0]!.raise(3016);
  FakeShaka.players[0]!.raise(3016);
  await settle();
  p.picture();
  assert.equal(FakeShaka.players[0]!.calls.at(-1), "destroy", "two players were left on one picture");
  assert.deepEqual(p.shown(), ["starting", "playing dash, 8 channels", "starting", "playing hls, null channels"]);

  FakeHls.last!.raise({ fatal: true, details: "fragLoadError", type: "networkError" });
  await settle();
  assert.equal(p.shown().at(-1), "blocked");
  assert.equal(FakeHls.last!.calls.at(-1), "destroy");
  assert.deepEqual([FakeShaka.players.length, FakeHls.instances.length], [1, 1], "it went round again");
  assert.deepEqual(said(), [
    "preview of Slate: the DASH copy would not play (Shaka error 3016), playing the backup copy",
    "preview of Slate: the HLS copy would not play (fragLoadError)",
  ]);
  p.stop();
});

test("a DASH copy that never shows a picture gives way to HLS", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  FakeShaka.load = () => new Promise(() => {});
  const p = start();
  await turns();
  mock.timers.tick(START_WITHIN_MS - 1);
  await turns();
  assert.equal(FakeHls.instances.length, 0);
  let letGo = () => {};
  FakeShaka.letGo = () => new Promise((r) => (letGo = r));
  mock.timers.tick(1);
  await turns();
  assert.equal(FakeShaka.players[0]!.calls.at(-1), "destroy");
  assert.equal(FakeHls.instances.length, 0, "HLS started on a picture Shaka still held, and would lose it when Shaka let go");
  letGo();
  await turns();
  assert.equal(FakeHls.instances.length, 1);
  assert.match(said()[0]!, /no picture after 20 s/);
  p.picture();
  mock.timers.tick(START_WITHIN_MS * 3);
  await turns();
  assert.deepEqual(p.shown(), ["starting", "starting", "playing hls, null channels"], "a deadline outlived the picture it waited for");
  p.stop();
});

test("a picture that is playing has no deadline", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const p = start();
  await turns();
  p.picture();
  mock.timers.tick(START_WITHIN_MS * 3);
  await turns();
  assert.deepEqual(p.shown(), ["starting", "playing dash, 8 channels"]);
  p.stop();
});

test("a browser that will not start the picture, and one that stops it, both fall back", async () => {
  const refused = start(AT, () => Promise.reject(new Error("NotSupportedError")));
  await settle();
  assert.deepEqual([FakeShaka.players.length, FakeHls.instances.length], [1, 1]);
  await settle();
  assert.deepEqual(refused.shown(), ["starting", "starting", "blocked"]);
  refused.stop();

  // Native HLS reports nothing but the element's own error.
  const p = start({ ...AT, dash: null } as unknown as typeof AT);
  await settle();
  p.picture();
  p.broken();
  await settle();
  assert.equal(p.shown().at(-1), "blocked");
  p.stop();
});

test("neither address: blocked, and it says why", async () => {
  const p = start({ dash: null, hls: null } as unknown as typeof AT);
  await settle();
  assert.deepEqual(p.shown(), ["blocked"]);
  assert.deepEqual(said(), ["preview of Slate: the HLS copy would not play (Resi gave no address for it)"]);
  p.stop();
});

test("stopped while a player is still starting, nothing is left playing and nothing more starts", async () => {
  let loaded = () => {};
  FakeShaka.load = () => new Promise((r) => (loaded = r));
  const p = start();
  await settle();
  p.stop();
  assert.equal(FakeShaka.players[0]!.calls.at(-1), "destroy", "a slow manifest was still being asked for");
  loaded();
  await settle();
  assert.equal(FakeHls.instances.length, 0);

  const q = start();
  q.stop();
  FakeShaka.load = () => Promise.reject(new Error("x"));
  await settle();
  assert.equal(FakeShaka.players.length, 1, "a preview stopped while Shaka was downloading started playing");
  assert.equal(FakeHls.instances.length, 0, "a stopped preview fell back");
  assert.deepEqual(said(), []);
});

/** settle() waits on a timer, which these tests hold. */
async function turns(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

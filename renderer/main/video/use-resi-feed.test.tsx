// use-resi-feed.test.tsx: a Resi feed on a screen, through the real Video widget: what it
// plays, when it asks for the address again, and what it says when there is nothing.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import { act } from "react";

import { fakeNetwork, reply } from "../../../main/services/fixtures/fake-network.js";
import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { FakeHls, installFakeHls } from "../../test-fixtures/fake-hls.js";
import type { ResiFeedDevice, ResiFeedsDTO } from "@main/types/resi";
import { DEFAULT_VIDEO_PORTS } from "@main/types/video";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
const nodeAbortController = globalThis.AbortController;
// jsdom's listeners refuse a signal from Node's.
globalThis.AbortController = window.AbortController;

const { render, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { VideoObject } = await import("./video-object.js");
const { ASK_AGAIN_MS } = await import("./use-resi-feed.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
after(async () => {
  globalThis.AbortController = nodeAbortController;
  await unmountAndTeardown(cleanup, teardown);
});

let seen: (on: boolean) => void;
class Observer {
  constructor(cb: (e: { isIntersecting: boolean }[]) => void) {
    seen = (on) => act(() => cb([{ isIntersecting: on }]));
  }
  observe(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Observer;

const slate = (over: Partial<ResiFeedDevice> = {}): ResiFeedDevice => ({
  id: "enc-slate", site: "", state: "live", event: null, stream: "one",
  format: { video: { codec: "HEVC", width: 1920, height: 1080, fps: 59.94, kbps: 6000 }, audio: null }, ...over,
});
const account = (encoders: ResiFeedDevice[] | null = [slate()], over: Partial<ResiFeedsDTO> = {}): ResiFeedsDTO => ({ account: "connected", encoders, decoders: [], rev: ++rev, ...over });
let rev = 0;
let resi: ResiFeedsDTO;
let playback: () => unknown;
let decodes: string[];
let undo: () => void;
let deviceId = "enc-slate";

const net = fakeNetwork({
  "GET /api/video/state": () => ({
    rev: 1, relay: { state: "off" }, kinds: ["resi"], ports: DEFAULT_VIDEO_PORTS, binaryPresent: false, archivePresent: false, screens: [],
    feeds: [{ id: "hall", name: "Hall feed", kind: "resi", sourceLine: "", source: { kind: "resi", device: "encoder", id: deviceId }, play: { via: "resi", device: "encoder", id: deviceId }, status: { state: null } }],
  }),
  "GET /api/resi/feeds": () => resi,
  "GET /api/resi/playback?id&kind": () => playback(),
});
const address = (name: string) => `https://media.example/${name}.m3u8`;
const asked = () => net.sent("GET /api/resi/playback?id&kind").length;
/** The addresses given to the player, in order. */
const played = () => FakeHls.instances.map((h) => h.calls[0]!.replace("loadSource ", ""));

beforeEach(() => {
  cleanup();
  __resetReplayCacheForTests();
  net.requests.length = 0;
  deviceId = "enc-slate";
  resi = account();
  playback = () => ({ dash: null, hls: address("one") });
  decodes = ["hvc1"];
  undo = installFakeHls();
  (globalThis as unknown as { MediaSource: { isTypeSupported: (t: string) => boolean } }).MediaSource.isTypeSupported = (t) => decodes.some((c) => t.includes(c));
});
afterEach(() => {
  mock.timers.reset();
  cleanup();
  undo();
});

async function turns(): Promise<void> {
  for (let i = 0; i < 6; i++) await act(async () => void (await new Promise((r) => setImmediate(r))));
}
async function show(whenOffline?: "nothing"): Promise<void> {
  const config = { type: "video", feedId: "hall", whenOffline } as Extract<LayoutObjectConfig, { type: "video" }>;
  render(React.createElement(VideoObject, { o: { id: "o", x: 0, y: 0, w: 1, h: 1, z: 0, config }, config, appLogo: null, appLogoMonochrome: false, allowHls: true, quality: "auto", outputs: undefined }));
  await turns();
  seen(true);
  await turns();
}
async function push(next: ResiFeedsDTO): Promise<void> {
  await act(async () => FakeEventSource.last!.push("resi:feeds", next));
  await turns();
}
const says = (text: string) => screen.queryByText(text) !== null;

test("plays the address it asked for with the relay off, and nothing is asked while it is off screen", async () => {
  const config = { type: "video", feedId: "hall" } as Extract<LayoutObjectConfig, { type: "video" }>;
  render(React.createElement(VideoObject, { o: { id: "o", x: 0, y: 0, w: 1, h: 1, z: 0, config }, config, appLogo: null, appLogoMonochrome: false, allowHls: true, quality: "auto", outputs: undefined }));
  await settle();
  assert.equal(net.requests.filter((r) => r.path.startsWith("/api/resi")).length, 0, "a feed nobody can see had the server ask Resi");
  seen(true);
  await turns();
  assert.deepEqual(played(), [address("one")]);
});

test("until the server has asked Resi it says it is connecting, and a server that restarts leaves the picture be", async () => {
  const unread = () => account(null, { account: "unread", decoders: null });
  resi = unread();
  await show();
  assert.ok(says("Connecting to Hall feed"));
  await push(account());
  await push(unread());
  await push(account());
  assert.deepEqual(played(), [address("one")]);
  assert.equal(FakeHls.last!.calls.includes("destroy"), false, "a restart took down a picture that does not come from the server");
});

test("a feed set to another device lets the first one's picture go, in an outage too", async () => {
  await show();
  await push(account(null, { account: "unreachable", decoders: null }));
  deviceId = "enc-flint";
  const state = await fetch("/api/video/state").then((r) => r.json());
  await act(async () => FakeEventSource.last!.push("video:state", { ...state, rev: 2 }));
  await turns();
  assert.equal(FakeHls.last!.calls.at(-1), "destroy", "one encoder's picture stood under another's name");
  assert.ok(says("Resi unreachable"));
});

test("a browser with only HEVC's other name plays it", async () => {
  decodes = ["hev1"];
  await show();
  assert.deepEqual(played(), [address("one")]);
});

test("a new event swaps the picture once its address is known; the same event read again does not restart it", async () => {
  await show();
  await push(account());
  assert.deepEqual([asked(), played().length], [1, 1]);
  let answer = (_: unknown): void => {};
  playback = () => new Promise((r) => (answer = r));
  await push(account([slate({ stream: "two" })]));
  assert.equal(FakeHls.instances[0]!.calls.includes("destroy"), false, "the picture went before there was another");
  answer({ dash: null, hls: address("two") });
  await turns();
  assert.deepEqual(played(), [address("one"), address("two")]);
  assert.equal(FakeHls.instances[0]!.calls.at(-1), "destroy");
});

test("what it says when there is nothing to play", async () => {
  await show();
  const cases: [ResiFeedsDTO, string, string][] = [
    [account([slate({ state: "off-air", stream: null })]), "Off air", "It will appear here when the stream starts"],
    [account([slate({ state: "no-stream", stream: null })]), "Hall feed is unavailable", "Resi lists no stream for its encoder yet"],
    [account([slate({ state: "stopped-reporting", stream: null })]), "Hall feed is unavailable", "Its encoder has stopped reporting"],
    [account([]), "Hall feed is unavailable", "Its encoder is not on the Resi account"],
    [account(null), "Hall feed is unavailable", "Resi's encoder list could not be read"],
    [account(null, { account: "off", decoders: null }), "Resi is off", "Turn it on under Integrations to play this feed"],
  ];
  for (const [state, big, small] of cases) {
    await push(state);
    assert.deepEqual([says(big), says(small)], [true, true], `${big}, ${small}`);
    assert.equal(FakeHls.instances.at(-1)!.calls.at(-1), "destroy", `still playing under "${big}"`);
  }
  await push(account());
  assert.deepEqual(played(), [address("one"), address("one")], "it did not come back");
});

test("a widget set to show nothing when offline shows nothing off air", async () => {
  resi = account([slate({ state: "off-air", stream: null })]);
  await show("nothing");
  assert.equal(says("Off air"), false);
});

test("a screen that cannot decode the stream says which, and downloads none of it", async () => {
  decodes = [];
  await show();
  assert.ok(says("This screen cannot play HEVC video"));
  assert.deepEqual([played(), asked()], [[], 0]);
});

test("Resi out of reach does not stop a picture from its media host, and a screen with none says so", async () => {
  await show();
  const gone = () => account(null, { account: "unreachable", decoders: null });
  await push(gone());
  assert.equal(FakeHls.last!.calls.includes("destroy"), false, "an outage of Resi's own servers took the picture down");
  await push(account());
  assert.equal(played().length, 1, "the picture restarted when Resi answered");

  await push(account([slate({ state: "off-air", stream: null })]));
  await push(gone());
  assert.ok(says("Resi unreachable"), "a stream that had ended was played again");
});

test("an address that cannot be had is asked for again, and said once", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  playback = () => reply(404, { error: "none" });
  await show();
  for (let i = 0; i < 2; i++) {
    act(() => mock.timers.tick(ASK_AGAIN_MS));
    await turns();
  }
  assert.equal(asked(), 3);
  assert.equal(net.logs.filter((l) => l.tag === "video").length, 1);
  playback = () => ({ dash: null, hls: address("one") });
  act(() => mock.timers.tick(ASK_AGAIN_MS));
  await turns();
  assert.deepEqual(played(), [address("one")]);
});

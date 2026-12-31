// resi-route.test.tsx — the Resi page: what each state of the account shows, in the
// approved mockup's words, and that nothing plays that nobody started.
//
// jsdom plays no media and has no Web Audio, so the players are stand-ins and a picture
// "arrives" when a test fires the element's event. Real levels are read in a browser.

import { strict as assert } from "node:assert";
import { registerHooks } from "node:module";
import { after, afterEach, beforeEach, mock, test } from "node:test";

import type { ResiDevice, ResiDevicesDTO } from "@main/types/resi";
import { fakeNetwork, reply } from "../../../main/services/fixtures/fake-network.js";
import { installRenderDom, settle } from "../../test-dom.js";
import { fakeAudioContext } from "../../test-fixtures/fake-audio-context.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { FakeHls, installFakeHls } from "../../test-fixtures/fake-hls.js";
import { FakeShaka, installFakeShaka } from "../../test-fixtures/fake-shaka.js";
import { decoder, encoder } from "../../test-fixtures/resi-devices.js";

/** Every module this file has loaded from Shaka's package. */
const shakaLoaded: string[] = [];
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("shaka-player")) shakaLoaded.push(specifier);
    return next(specifier, context);
  },
});

const teardown = installRenderDom({ matchMedia: true });
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
window.matchMedia = ((query: string) => ({ matches: query === "(any-pointer: fine)", media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

/** What the preview wall has set moving: jsdom lays nothing out and has no animate(). */
let moved: { el: Element; from: Keyframe; cancelled: boolean }[] = [];
window.Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
  const move = { el: this, from: frames[0]!, cancelled: false };
  moved.push(move);
  return { cancel: () => void (move.cancelled = true) };
} as never;

const { appProviders } = await import("../../test-fixtures/app-providers.js");
const { render, screen, fireEvent, within, act } = await appProviders();
const { useState } = await import("react");
const { ResiPage } = await import("./resi-route.js");
const { ASK_AGAIN_MS, ASK_TIMES, LOOK_MS } = await import("./preview-video.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } = await import("@tanstack/react-router");
const nodeAbortController = globalThis.AbortController;
// jsdom's listeners refuse a signal from Node's.
globalThis.AbortController = window.AbortController;
after(() => {
  globalThis.AbortController = nodeAbortController;
  teardown();
});

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const slate = (over = {}, channels = 8) => encoder({ startedAt: ago(18), ...over }, channels);
const flint = (over = {}) => encoder({ id: "enc-flint", name: "Flint Encoder", site: "Bramble House", startedAt: ago(17), mbps: 25.4, ...over }, 2);
const basalt = (over = {}) => encoder({ id: "enc-basalt", name: "Basalt Encoder", site: "Mobile rig", state: "off-air", startedAt: null, mbps: 0, stream: null, ...over });
const ALL: ResiDevice[] = [slate(), flint(), basalt(), decoder(), decoder({ id: "ven-alder", name: "Reed Decoder", site: "Alder Room", event: "Bramble House" }, 2)];

let account: Omit<ResiDevicesDTO, "rev">;
let resi: { enabled: boolean; connection: string };
let notListed = false;
let samples: { at: string; mbps: number }[];
const net = fakeNetwork({
  "GET /api/resi/devices": () => ({ rev: 1, ...account }),
  "GET /api/integrations": () => ({ descriptors: [{ id: "resi", label: "Resi" }], states: [{ id: "resi", message: null, config: {}, ...resi }] }),
  "GET /api/resi/history?minutes": () => ({ sampleSec: 60, unreadable: [], devices: [{ id: "enc-slate", samples }] }),
  "GET /api/resi/playback?id&kind": (req) => notListed ? reply(404, { error: "no running stream" }) : ({ dash: `https://media.example/${req.query.get("id")}.mpd`, hls: `https://media.example/${req.query.get("id")}.m3u8` }),
});

let undo: (() => void)[] = [];
beforeEach(() => {
  // The page's one-second clock would tick between two steps of a test.
  mock.timers.enable({ apis: ["setInterval"] });
  undo = [installFakeHls(), installFakeShaka()];
  net.requests.length = 0;
  account = { connected: true, updatedAt: new Date().toISOString(), devices: ALL };
  resi = { enabled: true, connection: "connected" };
  samples = [];
  notListed = false;
  moved = [];
});
afterEach(() => {
  mock.timers.reset();
  undo.forEach((u) => u());
  __resetReplayCacheForTests();
});

type Tab = Parameters<typeof ResiPage>[0]["tab"];

/** The page at `first`, its tabs picking which is shown as the address does. */
async function open(first: Tab = "encoders") {
  const Page = () => {
    const [tab, setTab] = useState(first);
    return <ResiPage tab={tab} onTab={setTab} />;
  };
  const router = createRouter({ routeTree: createRootRoute({ component: Page }), history: createMemoryHistory({ initialEntries: ["/"] }) });
  const r = render(<RouterProvider router={router as never} />);
  await act(settle);
  await act(settle);
  return r;
}
const words = (el: Element | null) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const column = (name: string) => screen.getAllByRole("region", { name }).at(-1)!;
const tile = (name: RegExp) => screen.getByRole("button", { name });
const press = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await act(settle);
};
const asked = () => net.sent("GET /api/resi/playback?id&kind").map((r) => r.query.get("id"));
const running = () => FakeShaka.players.filter((p) => p.calls.at(-1) !== "destroy").length;
/** The picture arrives in every preview. */
const arrive = async () => {
  for (const v of document.querySelectorAll("video")) await act(async () => void v.dispatchEvent(new window.Event("playing")));
};

test("everything working: each device's picture, state, clock and readings, side by side", async () => {
  samples = [14, 19.4, 18].map((mbps, i) => ({ at: ago(3 - i), mbps }));
  await open();
  assert.equal(words(screen.getByRole("tab", { name: /Encoders/ })), "Encoders2 live");
  assert.equal(words(screen.getByRole("tab", { name: /Decoders/ })), "Decoders2 playing");
  assert.match(document.body.textContent!, /Updated \d+ s ago/);
  assert.match(words(screen.getByRole("region", { name: "Previews" })), /^What the encoders are sending.*Slate EncoderLarkspur HallLive00:18:0\d.*Basalt EncoderMobile rigOff air/);
  assert.match(words(column("Slate Encoder")), /Input format1080p59.94.*Upload now19.0 Mbps.*14.0 to 19.4 Mbps, last 15 min$/);
  assert.match(words(column("Basalt Encoder")), /Audio levelsNo audio to show.*Nothing sent in the last 15 min$/);
  assert.equal(within(column("Slate Encoder")).getByRole("group", { name: "Audio levels" }).querySelectorAll("[data-lost]").length, 0);
  assert.equal(screen.queryByText("Quill Decoder") === null, true, "a decoder is on the Encoders tab");
});

test("a minute with no reading breaks the line instead of being drawn across", async () => {
  samples = [14, 15, 18, 19].map((mbps, i) => ({ at: ago([9, 8, 3, 2][i]!), mbps }));
  await open();
  const d = column("Slate Encoder").querySelector("path")!.getAttribute("d")!;
  assert.equal(d.replace(/[^ML]/g, ""), "MLML");
});

test("the Decoders tab: what each is playing, and what the picture is not", async () => {
  await open("decoders");
  const previews = words(screen.getByRole("region", { name: "Previews" }));
  assert.match(previews, /^What the decoders are playing/);
  assert.match(previews, /The stream each decoder is receiving\. Resi does not send back the picture at the decoder's output\.$/);
  assert.match(words(column("Quill Decoder")), /EventMorning service.*Held in buffer25 s.*LAN modeOn/);
});

test("no input: the line at the top, the count on the tab, and the reading", async () => {
  account.devices = [slate({ inputPresent: false, problems: [{ kind: "no-input", since: ago(1) }] }), flint(), decoder()];
  await open("decoders");
  // Said on both tabs.
  assert.equal(words(screen.getByRole("status")), "Slate EncoderNo input signal");
  assert.equal(words(screen.getByRole("tab", { name: /Encoders.*1 problem/ })), "Encoders1");
});

test("missing audio channels: the lost meters are drawn as lost", async () => {
  account.devices = [slate({ problems: [{ kind: "missing-audio", since: ago(1), channels: 2, expected: 8 }] }, 2)];
  await open();
  assert.equal(words(screen.getByRole("status")), "Slate EncoderAudio channels missing: 2 of 8");
  assert.equal(within(column("Slate Encoder")).getByRole("group", { name: "Audio levels" }).querySelectorAll("[data-lost]").length, 6);
});

test("stopped reporting: no picture, and no reading left standing", async () => {
  account.devices = [slate(), flint({ state: "stopped-reporting", problems: [{ kind: "stopped-reporting", since: ago(11) }] })];
  await open();
  assert.equal(words(screen.getByRole("status")), "Flint EncoderStopped reporting 11 min ago");
  assert.equal(words(screen.getByRole("status").querySelector("[aria-hidden=true]:not(svg)")), "11 min ago", "it is read out again every minute");
  assert.equal(words(tile(/^Flint Encoder/)), "No picture while it is not reporting");
  const col = column("Flint Encoder");
  assert.deepEqual([...new Set([...col.querySelectorAll("dd")].map(words))], ["\u2014"]);
  await press("Start previews");
  assert.deepEqual(asked(), ["enc-slate"]);
});

test("Resi unreachable: every reading hidden, and nothing to start", async () => {
  account = { connected: false, updatedAt: ago(5), devices: [slate({ state: "unknown", problems: [{ kind: "no-input", since: ago(9) }] }), flint({ state: "unknown" })] };
  resi.connection = "error";
  await open();
  assert.match(document.body.textContent!, /Resi cannot be reached\. The last readings are hidden until it answers\./);
  assert.equal(/No input signal|Updated/.test(document.body.textContent!), false, "an old problem or age is still claimed");
  assert.equal(words(tile(/^Slate Encoder/)), "Resi unreachable");
  assert.equal(/border-danger/.test(tile(/^Slate Encoder/).className), false, "an old problem still marks its picture");
  assert.deepEqual([...new Set([...document.querySelectorAll("dd")].map(words))], ["\u2014"]);
  assert.equal((screen.getByRole("button", { name: "Start previews" }) as HTMLButtonElement).disabled, true);
});

test("not set up, nothing read yet, and nothing watched are told apart", async () => {
  account.devices = null;
  resi = { enabled: false, connection: "disconnected" };
  const a = await open();
  assert.match(document.body.textContent!, /Resi is not set up/);
  a.unmount();

  resi = { enabled: true, connection: "connected" };
  const b = await open();
  assert.match(document.body.textContent!, /Waiting for the first reading/);
  b.unmount();

  account.devices = [slate()];
  await open("decoders");
  assert.match(document.body.textContent!, /No decoder is being watched/);
});

test("nothing is asked for or downloaded until Start previews, then once for each running device", async () => {
  await open();
  assert.deepEqual([asked().length, FakeShaka.loads, FakeHls.instances.length, document.querySelectorAll("video").length], [0, 0, 0, 0]);
  assert.match(words(column("Slate Encoder")), /Start previews to see levels/);

  await press("Start previews");
  assert.deepEqual(asked().sort(), ["enc-flint", "enc-slate"]);
  await arrive();
  assert.equal(running(), 2);
  // A new reading of the same broadcast is not a new stream.
  await act(async () => FakeEventSource.last!.push("resi:devices", { rev: 2, ...account, devices: ALL.map((d) => ({ ...d, mbps: 3 })) }));
  await act(settle);
  assert.match(words(column("Slate Encoder")), /Upload now3.0 Mbps/);
  assert.equal(asked().length, 2, "a reading restarted the pictures");
  assert.deepEqual(shakaLoaded, [], "the page brings Shaka in before a preview needs it");

  await press("Stop previews");
  assert.deepEqual([running(), document.querySelectorAll("video").length], [0, 0]);
});

test("previews can be stopped while Resi is unreachable, and stay stopped when it answers", async () => {
  await open();
  await press("Start previews");
  await act(async () => FakeEventSource.last!.push("resi:devices", { rev: 2, ...account, connected: false }));
  assert.equal((screen.getByRole("button", { name: "Stop previews" }) as HTMLButtonElement).disabled, false);
  await press("Stop previews");
  await act(async () => FakeEventSource.last!.push("resi:devices", { rev: 3, ...account }));
  await act(settle);
  assert.equal(running(), 0);
});

test("a new broadcast from the same encoder is asked for again", async () => {
  await open();
  await press("Start previews");
  await act(async () => FakeEventSource.last!.push("resi:devices", { rev: 2, ...account, devices: [slate({ startedAt: ago(0) }), flint()] }));
  await act(settle);
  assert.deepEqual(asked().filter((id) => id === "enc-slate").length, 2);
  assert.equal(running(), 2);
});

test("leaving the tab, leaving the page and hiding it each stop every player", async () => {
  const p = await open();
  await press("Start previews");
  assert.equal(running(), 2);
  fireEvent.click(screen.getByRole("tab", { name: /Decoders/ }));
  await act(settle);
  assert.equal(running(), 0, "the Encoders tab's previews went on under the Decoders tab");
  assert.ok(screen.getByRole("button", { name: "Start previews" }));

  await press("Start previews");
  assert.equal(running(), 2);
  Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
  try {
    await act(async () => void document.dispatchEvent(new window.Event("visibilitychange")));
    await act(settle);
    assert.equal(running(), 0, "a hidden page went on playing");
  } finally {
    delete (document as unknown as { visibilityState?: string }).visibilityState;
  }

  await press("Start previews");
  assert.equal(running(), 2);
  p.unmount();
  await settle();
  assert.equal(running(), 0, "the page left its players behind");
});

test("a preview neither copy will play says so, and is not tried again by itself", async () => {
  account.devices = [slate()];
  FakeShaka.load = () => Promise.reject(Object.assign(new Error(), { code: 1002 }));
  await open();
  await press("Start previews");
  assert.equal(FakeHls.instances.length, 1);
  await act(async () => FakeHls.last!.raise({ fatal: true, details: "manifestLoadError", type: "networkError" }));
  await act(settle);
  await act(settle);
  assert.equal(words(tile(/^Slate Encoder/)), "Preview unavailableResi would not play the stream here");
  assert.equal(tile(/^Slate Encoder/).getAttribute("aria-description"), "Preview unavailable. Resi would not play the stream here");
  assert.match(words(column("Slate Encoder")), /Needs a preview, and this one is blocked/);
  assert.deepEqual([asked().length, FakeShaka.players.length, FakeHls.instances.length], [1, 1, 1], "it went round again");

  await press("Stop previews");
  await press("Start previews");
  assert.equal(asked().length, 2, "starting them again did not try again");
});

test("meters that cannot move say why, with no Web Audio to read", async () => {
  account.devices = [flint()];
  await open();
  await press("Start previews");
  await arrive();
  assert.match(words(column("Flint Encoder")), /No sound measured/);
});

test("one picture is made large, and all of them come back, with its preview still playing", async () => {
  await open();
  await press("Start previews");
  await press("Make Flint Encoder large");
  assert.equal(screen.getByRole("button", { name: "Show all" }).getAttribute("aria-pressed"), "true");
  await press("Show all");
  assert.ok(screen.getByRole("button", { name: "Make Flint Encoder large" }));
  assert.deepEqual([asked().length, running()], [2, 2]);
});

test("the wall travels when a picture is made large or put back, and holds still for reduced motion", async (t) => {
  // A picture is 100 wide, and 300 while its own button says it is large.
  t.mock.method(window.Element.prototype, "getBoundingClientRect", function (this: Element) {
    const large = this.matches("[aria-label$='show all']");
    return { left: 0, top: 0, width: large ? 300 : 100, height: large ? 200 : 60 } as DOMRect;
  });
  await open();
  const picture = tile(/^Flint Encoder, /);
  const start = () => moved.find((m) => m.el === picture)?.from;
  assert.deepEqual(moved, [], "the wall moved before anything was pressed");

  await press("Make Flint Encoder large");
  assert.deepEqual([start()?.transform, start()?.zIndex], ["translate(0px, 0px) scale(0.3333333333333333)", 1]);
  // Three devices, each a picture, a name, a state and its arrows, and the wall itself.
  assert.equal(moved.length, 13);

  const first = moved as { cancelled: boolean }[];
  moved = [];
  await press("Show all");
  assert.ok(first.every((m) => m.cancelled), "a move still running was measured as if it were where things rest");
  assert.deepEqual([start()?.transform, start()?.zIndex], ["translate(0px, 0px) scale(3)", undefined]);

  moved = [];
  const { matchMedia } = window;
  t.after(() => void (window.matchMedia = matchMedia));
  window.matchMedia = ((q: string) => ({ ...matchMedia(q), matches: q.includes("reduce") })) as typeof matchMedia;
  await press("Make Flint Encoder large");
  assert.deepEqual(moved, []);
});

test("the page asks for the devices by name, which is what has the server read them", async () => {
  await open();
  // The report is sent 200 ms after the page subscribes.
  await act(() => new Promise((r) => setTimeout(r, 400)));
  const channels = net.sent("POST /api/events/subscribe").at(-1)?.body as { channels: string[] } | undefined;
  assert.ok(channels?.channels.includes("resi:devices"), JSON.stringify(channels));
});

test("the meters follow the sound, and the page lets go of it all when it stops", async (t) => {
  const made: ReturnType<typeof fakeAudioContext>[] = [];
  const g = globalThis as { AudioContext?: unknown };
  // Called with `new`, which gives back the object it returns.
  g.AudioContext = function () {
    made.push(fakeAudioContext());
    return made.at(-1);
  };
  t.after(() => delete g.AudioContext);
  // One manifest read failed on the server: how many channels there are is not known yet.
  account.devices = [slate({ stream: null })];
  await open();
  await press("Start previews");
  await arrive();
  await act(async () => FakeEventSource.last!.push("resi:devices", { rev: 2, ...account, devices: [slate()] }));
  await act(async () => mock.timers.tick(LOOK_MS));
  assert.equal(made.length, 1);
  assert.equal(asked().length, 1, "the picture was started again to find its channels");
  assert.deepEqual(FakeShaka.players[0]!.calls[0], "channels 8", "the stereo copy could be chosen");
  made[0]!.level = 0.1;
  await act(async () => mock.timers.tick(LOOK_MS));
  const bars = [...column("Slate Encoder").querySelectorAll<HTMLElement>("[style]")].map((b) => b.style.clipPath);
  assert.deepEqual([bars.length, ...new Set(bars)], [8, "inset(33.3% 0px 0px)"]);

  await press("Stop previews");
  assert.deepEqual([made[0]!.running, made[0]!.sources, made[0]!.state], [0, 0, "closed"]);
});

test("silence from the start is said on the page and logged once", async (t) => {
  const g = globalThis as { AudioContext?: unknown };
  g.AudioContext = function () {
    return fakeAudioContext();
  };
  t.after(() => delete g.AudioContext);
  account.devices = [slate()];
  await open();
  await press("Start previews");
  for (const v of document.querySelectorAll("video")) Object.defineProperties(v, { paused: { value: false }, readyState: { value: 4 } });
  await arrive();
  await act(async () => mock.timers.tick(LOOK_MS * 5));
  assert.match(words(column("Slate Encoder")), /No sound measured\. Safari does not share it; try Chrome\./);
  assert.deepEqual(net.logs.map((l) => l.message), ["preview of Slate Encoder: No sound measured. Safari does not share it; try Chrome."]);
});

test("a broadcast Resi has not listed yet is asked for again, and only so many times", async () => {
  const turns = () => act(async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); });
  const wait = async () => { await act(async () => mock.timers.tick(ASK_AGAIN_MS)); await turns(); };
  notListed = true;
  account.devices = [decoder()];
  await open("decoders");
  mock.timers.reset();
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  fireEvent.click(screen.getByRole("button", { name: "Start previews" }));
  await turns();
  await wait();
  assert.equal(asked().length, 2);
  assert.equal(/Preview unavailable/.test(document.body.textContent!), false, "it gave up on a stream that is about to be listed");
  notListed = false;
  await wait();
  assert.equal(running(), 1);

  fireEvent.click(screen.getByRole("button", { name: "Stop previews" }));
  notListed = true;
  net.requests.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "Start previews" }));
  await turns();
  for (let i = 0; i < ASK_TIMES * 2; i++) await wait();
  assert.equal(asked().length, ASK_TIMES);
  assert.match(document.body.textContent!, /Preview unavailable/);
  // The file's own clean-up waits on a real timer.
  mock.timers.reset();
  await press("Stop previews");
});

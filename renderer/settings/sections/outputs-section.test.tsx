// outputs-section.test.tsx — the Screens card's struggling-feed and lagging-feed
// warning boxes.
//
// Driven through the real OutputRow — the same component screens-route.tsx
// says the card IS ("This card is OutputsSection's OutputRow, extended") —
// with a `struggles` prop shaped the way OutputsSection computes it from a
// real video:state, never by reading source text or asserting on the copy
// function in isolation.
//
// NOT covered here, and not yet verified anywhere else either: the approved
// mockup shows the box sitting visually under the live preview with the
// app's own spacing and warn-tint colour. jsdom loads no stylesheet and
// reports every offsetHeight/getBoundingClientRect as zero, so neither is
// observable in this environment — a real browser has to confirm both.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND — node:assert inspects
// `actual` to build its failure message, and inspecting a live jsdom element
// does not finish in any useful time.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { fakeNetwork } from "@main/services/fixtures/fake-network";

import { eventually, installRenderDom, mountInAct } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { idleReads } from "../../test-fixtures/idle-reads.js";
import { DEFAULT_VIDEO_PORTS } from "@main/types/video";

const teardown = installRenderDom();

const { render, screen, cleanup, within } = await appProviders();
const React = await import("react");
const { OutputRow, OutputsSection, streamSentence, struggleSentences } = await import("./outputs-section.js");
const { DEFAULT_STAGE_STATE } = await import("../../main/test-render-ctx.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");

type Output = import("@main/types/views").Output;
type VideoState = import("@main/types/video").VideoState;
type SectionHandlers = import("../types.js").SectionHandlers;

after(teardown);
afterEach(() => {
  groupsReadFails = false;
  net.requests.length = 0;
  __resetReplayCacheForTests();
});

const OUTPUT: Output = { id: "display-1", name: "Left Mic Display", viewId: null };

const TEST_PORTS = DEFAULT_VIDEO_PORTS;

/**
 * A minimal but real VideoState, the shape video:state hydrates the
 * OutputsSection-level test with (via GET /api/video/state — the same read
 * use-video-state.ts's useStatusChannel issues on mount). Two feeds, so the
 * "unrelated feed on the same screen is unaffected" case has something to
 * point at.
 */
function videoState(screens: VideoState["screens"]): VideoState {
  return {
    rev: 1,
    relay: { state: "off" },
    kinds: ["pull", "push", "embed", "external"],
    ports: TEST_PORTS,
    binaryPresent: true,
    archivePresent: true,
    feeds: [
      { id: "program", name: "Program (IMAG)", kind: "external", sourceLine: "x", source: { kind: "external", url: "x" }, play: { via: "external", url: "x", protocol: "whep" }, status: { state: null } },
      { id: "ptz", name: "Stage PTZ", kind: "external", sourceLine: "y", source: { kind: "external", url: "y" }, play: { via: "external", url: "y", protocol: "whep" }, status: { state: null } },
    ],
    screens,
  };
}

// ScreenDevice's own useDevices() reads GET /api/devices on mount — answered with an
// empty bound list so the card renders no "machine showing this screen" strip.
// IconTint reaches for the shared stage-state hydrate on mount too (every icon-tinted
// control does), so /api/state is answered as well. The section reads the message
// groups too. None of these is what this file tests, except that the page must
// survive the groups read failing, which `groupsReadFails` makes it do for one test.
// video:state is answered per test via `stubVideoState`, set fresh before each render.
let currentVideoState: VideoState = videoState([]);
function stubVideoState(state: VideoState): void {
  currentVideoState = state;
}
let groupsReadFails = false;
const idle = idleReads("GET /api/displays/presence", "GET /api/messages");
const net = fakeNetwork({
  ...idle,
  "GET /api/devices": { scanning: false, seen: [], matches: {}, bound: [] },
  "GET /api/messages": () => {
    if (groupsReadFails) throw new TypeError("Failed to fetch");
    return idle["GET /api/messages"];
  },
  "GET /api/state": DEFAULT_STAGE_STATE,
  "GET /api/video/state": () => currentVideoState,
});

function renderRow(
  struggles: Parameters<typeof OutputRow>[0]["struggles"],
  lags: Parameters<typeof OutputRow>[0]["lags"] = [],
  extra: Partial<Parameters<typeof OutputRow>[0]> = {},
) {
  return render(
    React.createElement(OutputRow, {
      output: OUTPUT,
      views: [],
      baseUrl: "http://192.168.1.50:8788",
      online: true,
      struggles,
      lags,
      canRemove: true,
      iconKey: OUTPUT.id,
      onRename: () => {},
      onRenameView: () => {},
      onSetView: () => {},
      messageGroups: { groups: [], known: true, failed: false },
      panelOpen: false,
      onSelect: () => {},
      onRefresh: () => {},
      onRemove: () => {},
      onRequestNewView: () => {},
      ...extra,
    }),
  );
}

test("struggleSentences: dropped frames, stalls alone, both, and the 720p line", () => {
  const drops = { droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 0, width: 1920, height: 1080 };
  assert.deepEqual(struggleSentences(drops), [
    "This screen dropped 240 frames in the last minute.",
    "The feed is 1920 × 1080; a Pi 4 plays 1280 × 720 smoothly. Lower the encoder's output to 720p.",
  ]);
  assert.deepEqual(struggleSentences({ ...drops, width: 1280, height: 720 }), ["This screen dropped 240 frames in the last minute."], "720p and below: no resolution line");
  assert.deepEqual(struggleSentences({ ...drops, droppedInWindow: 0, stallsInWindow: 5 }), ["This screen stalled 5 times in the last minute; check its network."], "stalls alone lead, with no decode advice even above 720p");
  assert.deepEqual(struggleSentences({ ...drops, stallsInWindow: 3, width: 1280, height: 720 }), [
    "This screen dropped 240 frames in the last minute.",
    "It stalled 3 times; check this screen's network.",
  ]);
  assert.deepEqual(
    struggleSentences({ ...drops, droppedInWindow: 50, stallsInWindow: 3 }),
    ["This screen stalled 3 times in the last minute; check its network."],
    "exactly 5% dropped is under the line the server struggles a pair on, so stalls alone lead",
  );
});

test("a screen with nothing struggling shows no warning box at all", () => {
  renderRow([]);
  assert.equal(screen.queryByText(/Struggling with/) === null, true, "a clean screen must show no struggle box");
});

test("a struggling screen shows the lead sentence and the dropped-frames sentence, bold lead first", () => {
  renderRow([{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 0, width: 1920, height: 1080 }]);
  const box = screen.getByText(/Struggling with Program \(IMAG\)\./);
  assert.equal(box.tagName, "SPAN", "the lead sentence must be its own element (bold), not plain text run into the body");
  assert.equal(box.className.includes("font-semibold"), true, "the lead sentence must read bold");
  const container = within(box.parentElement!);
  assert.ok(container.getByText(/This screen dropped 240 frames in the last minute\./), "the dropped-frames sentence must follow the lead");
});

test("the 720p-encoder sentence appears only when the feed is taller than 720p", () => {
  renderRow([{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 0, width: 1920, height: 1080 }]);
  assert.ok(
    screen.getByText(/The feed is 1920 × 1080; a Pi 4 plays 1280 × 720 smoothly\. Lower the encoder's output to 720p\./),
    "a 1080p feed must carry the resolution sentence",
  );

  cleanup();
  renderRow([{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 0, width: 1280, height: 720 }]);
  assert.equal(
    screen.queryByText(/a Pi 4 plays/) === null,
    true,
    "a feed already at 720p or below must not carry the resolution sentence",
  );
});

test("the stall sentence appears only once stalls crossed STALLS_IN_WINDOW, using the exact count", () => {
  renderRow([{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 2, width: 1280, height: 720 }]);
  assert.equal(screen.queryByText(/stalled/) === null, true, "2 stalls (under STALLS_IN_WINDOW) must not carry the stall sentence");

  cleanup();
  renderRow([{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 3, width: 1280, height: 720 }]);
  assert.ok(
    screen.getByText(/It stalled 3 times; check this screen's network\./),
    "3 stalls (at STALLS_IN_WINDOW) must carry the stall sentence with the exact count",
  );
});

test("the mockup's own drops-at-1080 example reads exactly as before, sourced from the episode", () => {
  renderRow([{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 0, width: 1920, height: 1080 }]);
  const box = screen.getByText(/Struggling with Program \(IMAG\)\./).parentElement!;
  assert.equal(
    box.textContent,
    "Struggling with Program (IMAG). This screen dropped 240 frames in the last minute. " +
      "The feed is 1920 × 1080; a Pi 4 plays 1280 × 720 smoothly. Lower the encoder's output to 720p.",
  );
});

test("an episode that crossed stalls alone leads with the stall sentence and shows no dropped or 720 sentence, even above 720p", () => {
  renderRow([{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 0, decodedInWindow: 900, stallsInWindow: 5, width: 1920, height: 1080 }]);
  const box = screen.getByText(/Struggling with Program \(IMAG\)\./).parentElement!;
  assert.equal(
    box.textContent,
    "Struggling with Program (IMAG). This screen stalled 5 times in the last minute; check its network.",
    "stalls alone must lead the box, and skip the dropped-frames and resolution sentences entirely",
  );
});

test("two struggling feeds on one screen render two separate boxes, each naming its own feed", () => {
  renderRow([
    { feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 100, decodedInWindow: 1000, stallsInWindow: 0, width: 1280, height: 720 },
    { feedId: "ptz", feedName: "Stage PTZ", droppedInWindow: 50, decodedInWindow: 200, stallsInWindow: 0, width: 1280, height: 720 },
  ]);
  assert.ok(screen.getByText(/Struggling with Program \(IMAG\)\./));
  assert.ok(screen.getByText(/Struggling with Stage PTZ\./));
});

// ── The lagging box ───────────────────────────────────────────────────────

test("a lagging feed renders its own box: how much the screen holds, and where to look", () => {
  renderRow([], [{ feedId: "program", feedName: "Program (IMAG)", holdingMs: 2449 }]);
  const lead = screen.getByText("Holding 2.4 s of Program (IMAG) in its own buffer.");
  assert.equal(
    lead.parentElement!.textContent,
    "Holding 2.4 s of Program (IMAG) in its own buffer. The delay is held on this screen: check its network or decoding.",
  );
});

test("a screen both struggling and lagging on one feed shows both boxes", () => {
  renderRow(
    [{ feedId: "program", feedName: "Program (IMAG)", droppedInWindow: 100, decodedInWindow: 1000, stallsInWindow: 0, width: 1280, height: 720 }],
    [{ feedId: "program", feedName: "Program (IMAG)", holdingMs: 1500 }],
  );
  assert.ok(screen.getByText(/Struggling with Program \(IMAG\)\./));
  assert.ok(screen.getByText("Holding 1.5 s of Program (IMAG) in its own buffer."));
});

// ── Which stream a screen plays ───────────────────────────────────────────

test("streamSentence: how many feeds play at 720p, which one was moved there, and nothing with no 720p address about", () => {
  const f = (feedName: string, over: object = {}) => ({ feedId: feedName, feedName, ...over });
  const full = { stream: "full" } as const;
  const small = { stream: "720p" } as const;
  for (const [feeds, says] of [
    [[], null],
    [[f("Lobby"), f("Wide")], null],
    [[f("Program", full)], "Playing its feed in full."],
    [[f("Program", small)], "Playing its feed at 720p."],
    [[f("Program", full), f("Wide", full)], "Playing every feed in full."],
    [[f("Program", small), f("Wide", small)], "Playing every feed at 720p."],
    [[f("Program", full), f("Wide", small), f("Lobby")], "Playing 1 of 3 feeds at 720p."],
    [[f("Program", { ...small, moved: true }), f("Wide", small)], "Playing every feed at 720p. Moved Program there after it dropped too many frames."],
    [[f("Program", { ...small, moved: true }), f("Wide", { ...small, moved: true })], "Playing every feed at 720p. Moved Program and Wide there after they dropped too many frames."],
  ] as const) assert.equal(streamSentence(feeds), says);
});

test("a feed with a 720p address: the card says what plays, why it is the full feed, and never to change the encoder", async () => {
  const pair = (over: object) => ({
    outputId: OUTPUT.id, feedId: "program", via: "webrtc" as const, struggling: true, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0,
    width: 1920, height: 1080, reportedAt: Date.now(), episode: { droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080 }, laggingEpisode: null, ...over,
  });
  const show = async (output: Output, over: object) => {
    cleanup();
    __resetReplayCacheForTests();
    const state = videoState([pair(over)]);
    state.feeds[0]!.substream = { play: { via: "relay", whep: "/video/program_720p/whep", hls: "/video/program_720p/index.m3u8" }, status: { state: "standby" } };
    stubVideoState(state);
    const { container } = await mountInAct(render,
      React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: stageStateWith([output]), handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {} }),
    );
    await eventually(() => assert.ok(screen.getByText(/Struggling with Program \(IMAG\)\./)));
    return container.textContent!;
  };
  const down = await show(OUTPUT, { stream: "full", substreamDown: true });
  assert.ok(down.includes("Playing its feed in full."));
  assert.ok(down.includes("Program (IMAG)'s 720p address is not answering. This screen is playing the full feed."));
  assert.ok(!down.includes("Lower the encoder's output"), "the encoder already sends 720p");
  const forced = await show({ ...OUTPUT, videoQuality: "full" }, { stream: "full", substreamDown: false });
  assert.ok(forced.includes("Set this screen's Video quality to Auto or 720p."));
  assert.ok(!forced.includes("not answering"));
});

// ── The full wiring: OutputsSection itself, hydrated from a real video:state ──
//
// Everything above renders OutputRow directly with a hand-built `struggles`
// prop — proof the BOX'S OWN COPY is right. Nothing above touches how that
// prop gets BUILT: useVideoState()'s hydrate, filtering to struggling pairs
// only, and resolving a feedId to the feed's name. This is that path, through
// the real OutputsSection component, the same one screens-route.tsx renders.

const NOOP_HANDLERS = {
  sensors: [],
  handleRenameView: async () => {},
} as unknown as SectionHandlers;

function stageStateWith(outputs: Output[]) {
  return { outputs, views: [], iconColors: {}, publicUrl: "" } as unknown as Parameters<typeof OutputsSection>[0]["stageState"];
}

test("OutputsSection shows the struggling feed's box, correctly naming it from video:state.feeds — and nothing for a feed reporting clean", async () => {
  stubVideoState(
    videoState([
      { outputId: OUTPUT.id, feedId: "program", via: "webrtc", struggling: true, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: { droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080 }, laggingEpisode: null },
      { outputId: OUTPUT.id, feedId: "ptz", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 5, decodedInWindow: 4000, stallsInWindow: 0, width: 1280, height: 720, reportedAt: Date.now(), episode: null, laggingEpisode: null },
    ]),
  );
  await mountInAct(render, 
    React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: stageStateWith([OUTPUT]), handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {} }),
  );

  await eventually(() => assert.ok(screen.getByText(/Struggling with Program \(IMAG\)\./)));
  assert.ok(screen.getByText(/This screen dropped 300 frames in the last minute\./), "the box must carry THIS pair's own EPISODE numbers, not a placeholder");
  assert.equal(screen.queryByText(/Struggling with Stage PTZ/) === null, true, "a feed reporting clean on the same screen must get no box");
});

test("OutputsSection still draws the screen and its struggle box when the message groups cannot be read", async () => {
  groupsReadFails = true;
  stubVideoState(
    videoState([
      { outputId: OUTPUT.id, feedId: "program", via: "webrtc", struggling: true, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: { droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080 }, laggingEpisode: null },
    ]),
  );
  await mountInAct(render,
    React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: stageStateWith([OUTPUT]), handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {} }),
  );

  await eventually(() => assert.ok(screen.getByText(/Struggling with Program \(IMAG\)\./)));
  assert.ok(net.sent("GET /api/messages").length > 0, "the groups were never asked for, so their failure was not tested");
  assert.ok(screen.getByDisplayValue(OUTPUT.name), "the screen's own card must still be drawn");
});

test("OutputsSection builds the box from the pair's episode, not its live window, when the two differ", async () => {
  // The live window shares the episode's 240 dropped but has decoded ten
  // times as many frames (10000 vs the episode's 1000) with no stalls; the
  // episode, the worst minute of this struggle, was 240 dropped of 1000
  // decoded at 1080p with 4 stalls. Reading decodedInWindow off the live
  // window would put the drop fraction at 2.4% (under the 5% line) instead
  // of the episode's 24%, flipping the box to the stall-only line — so this
  // also catches a regression that maps every field but that one from the
  // episode. Every number in the box must be the episode's.
  stubVideoState(
    videoState([
      { outputId: OUTPUT.id, feedId: "program", via: "webrtc", struggling: true, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 240, decodedInWindow: 10000, stallsInWindow: 0, width: 1280, height: 720, reportedAt: Date.now(), episode: { droppedInWindow: 240, decodedInWindow: 1000, stallsInWindow: 4, width: 1920, height: 1080 }, laggingEpisode: null },
    ]),
  );
  await mountInAct(render, 
    React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: stageStateWith([OUTPUT]), handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {} }),
  );

  await eventually(() => assert.ok(screen.getByText(/Struggling with Program \(IMAG\)\./)));
  const box = screen.getByText(/Struggling with Program \(IMAG\)\./).parentElement!;
  assert.equal(
    box.textContent,
    "Struggling with Program (IMAG). This screen dropped 240 frames in the last minute. " +
      "The feed is 1920 × 1080; a Pi 4 plays 1280 × 720 smoothly. Lower the encoder's output to 720p. " +
      "It stalled 4 times; check this screen's network.",
  );
});

test("OutputsSection routes each screen's own struggles to its own card — a second, healthy screen shows no box for the first screen's struggle", async () => {
  const OTHER: Output = { id: "display-2", name: "Right Mic Display", viewId: null };
  stubVideoState(
    videoState([
      { outputId: OUTPUT.id, feedId: "program", via: "webrtc", struggling: true, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: { droppedInWindow: 300, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080 }, laggingEpisode: null },
      { outputId: OTHER.id, feedId: "program", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 0, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: null, laggingEpisode: null },
    ]),
  );
  await mountInAct(render, 
    React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: stageStateWith([OUTPUT, OTHER]), handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {} }),
  );

  await eventually(() => assert.ok(screen.getByText(/Struggling with Program \(IMAG\)\./)));
  // Exactly one box, not one per card — the same feed struggling on ONE
  // screen must not paint a warning on a screen playing it cleanly.
  assert.equal(screen.getAllByText(/Struggling with Program \(IMAG\)\./).length, 1, "only the struggling screen's own card gets a box");

  // The name is an editable field's VALUE (an <input>), not a text node —
  // getByDisplayValue is what matches that, not getByText. OutputRow's own
  // root div carries this exact class, unique to a screen card's outer
  // container (matched by a fixed classname substring rather than a guessed
  // number of parentElement hops, which would break the moment the markup
  // between the name field and the card root changes shape).
  const rightCard = screen.getByDisplayValue("Right Mic Display").closest('[class*="rounded-xl"]') as HTMLElement;
  assert.ok(rightCard, "expected the second screen's own card root");
  assert.equal(within(rightCard).queryByText(/Struggling with/), null, "the healthy second screen's own card must carry no box at all");
});

test("OutputsSection shows no struggle box for any screen before video:state has hydrated struggling data", async () => {
  stubVideoState(videoState([]));
  await mountInAct(render, 
    React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: stageStateWith([OUTPUT]), handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {} }),
  );
  await eventually(() => assert.ok(screen.getByText("Nothing assigned"))); // the unrouted-screen placeholder — proof the card mounted
  assert.equal(screen.queryByText(/Struggling with/) === null, true);
});

test("OutputsSection builds the lagging box from the pair's EPISODE — the worse figure, named by feed — and gives a screen not lagging none", async () => {
  const OTHER: Output = { id: "display-2", name: "Right Mic Display", viewId: null };
  // The live window figures differ from the episode on purpose: the box must
  // state the episode's 3200 ms, not the window's 90 ms.
  stubVideoState(
    videoState([
      { outputId: OUTPUT.id, feedId: "program", via: "webrtc", struggling: false, lagging: true, jitterBufferMsInWindow: 90, droppedInWindow: 0, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: null, laggingEpisode: { jitterBufferMs: 3200 } },
      { outputId: OUTPUT.id, feedId: "ptz", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: 20, droppedInWindow: 0, decodedInWindow: 4000, stallsInWindow: 0, width: 1280, height: 720, reportedAt: Date.now(), episode: null, laggingEpisode: null },
      { outputId: OTHER.id, feedId: "program", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: 20, droppedInWindow: 0, decodedInWindow: 4000, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: null, laggingEpisode: null },
    ]),
  );
  await mountInAct(render, 
    React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: stageStateWith([OUTPUT, OTHER]), handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {} }),
  );

  await eventually(() => assert.ok(screen.getByText("Holding 3.2 s of Program (IMAG) in its own buffer.")));
  assert.equal(screen.queryByText(/of Stage PTZ in its own buffer/) === null, true, "a feed reporting clean on the same screen gets no box");
  const rightCard = screen.getByDisplayValue("Right Mic Display").closest('[class*="rounded-xl"]') as HTMLElement;
  assert.equal(within(rightCard).queryByText(/in its own buffer/), null, "the second screen is not lagging and carries no box");
});

// ── The preview runs edge to edge inside its card ────────────────────────────
//
// jsdom loads no stylesheet, so a class is all it can see; how it LOOKS (9px from
// the rail to the preview's left edge) is checked in a browser. What this proves is
// the wiring that has failed before: the `bleed` reaching the preview box, and no
// wrapper between the card and the preview putting an inset or a radius back.

/** Every element from the preview iframe up to, but not including, the card root —
 *  the one `overflow-hidden rounded-xl` box, which is what frames a bleeding preview. */
function chainAbove(iframe: Element): Element[] {
  const chain: Element[] = [];
  let el = iframe.parentElement;
  while (el && !(el.classList.contains("overflow-hidden") && el.classList.contains("rounded-xl") && el.classList.contains("flex-col"))) {
    chain.push(el);
    el = el.parentElement;
  }
  assert.ok(el, "found no card root above the preview");
  return chain;
}

/** Any padding or margin on the sides, at any breakpoint: `px-3`, `p-3`, `ps-3`, `sm:mx-2`. */
const SIDE_SPACING = /^(?:[\w-]+:)*-?(?:p|m)[xlrse]?-\d/;

function assertBleeds(iframe: Element, what: string): Element[] {
  const chain = chainAbove(iframe);
  const box = chain[0]!;
  assert.ok(box.classList.contains("border-x-0"), `${what}: the preview box still has side borders`);
  assert.equal((box as HTMLElement).style.clipPath, "", `${what}: the preview box still clips to a radius`);
  for (const el of chain) {
    const classes = [...el.classList];
    assert.ok(!classes.some((c) => /(^|:)rounded/.test(c)), `${what}: a rounded corner sits between the card and the preview (${el.className})`);
    assert.ok(!classes.some((c) => SIDE_SPACING.test(c) && !/(^|:)(mt|mb|pt|pb)-/.test(c)), `${what}: something insets the preview sideways (${el.className})`);
  }
  return chain;
}

test("a screen card's preview has no side inset, side border or corner radius", async () => {
  const { container } = renderRow([], [], { output: { ...OUTPUT, viewId: "v1" }, onEditLayout: () => {} });
  await eventually(() => assert.ok(container.querySelector("iframe"), "the preview never mounted"));
  const chain = assertBleeds(container.querySelector("iframe")!, "screen card");
  // The focus ring is the button's LAST child: the hover and focus scrim also lights
  // on :focus-visible and would dim a ring that sits beneath it.
  const button = chain.find((el) => el.tagName === "BUTTON")!;
  assert.ok(button.lastElementChild!.classList.contains("ring-inset"), "the focus ring is not the last thing painted over the preview");
});

test("the same holds while the side panel follows, and the button still shows keyboard focus", async () => {
  const { container } = renderRow([], [], { output: { ...OUTPUT, viewId: "v1" }, onEditLayout: () => {}, panelOpen: true });
  await eventually(() => assert.ok(container.querySelector("iframe"), "the preview never mounted"));
  const chain = assertBleeds(container.querySelector("iframe")!, "following screen card");
  // An inset ring on the button paints under its opaque child, so the ring is its
  // own overlay inside the button. Deleting it leaves a focused preview unmarked.
  const button = chain.find((el) => el.tagName === "BUTTON")!;
  assert.ok(button.querySelector("span.ring-inset"), "the preview button has no focus ring over the preview");
});

test("a view-not-on-a-screen card's preview runs edge to edge the same way", async () => {
  stubVideoState(videoState([]));
  const view = { id: "v9", name: "Orphan board", kind: "slots" } as unknown as NonNullable<Parameters<typeof OutputsSection>[0]["stageState"]["views"]>[number];
  const state = { outputs: [], views: [view], iconColors: {}, publicUrl: "" } as unknown as Parameters<typeof OutputsSection>[0]["stageState"];
  const { container } = render(
    React.createElement(OutputsSection, { serviceTypesRead: undefined, stageState: state, handlers: NOOP_HANDLERS, panelOpen: false, selected: null, onSelect: () => {}, onAddScreen: () => {}, onRequestNewView: () => {}, onRemoveScreen: () => {}, onDeleteView: () => {}, onEditLayout: () => {} }),
  );
  await eventually(() => assert.ok(container.querySelector("iframe"), "the preview never mounted"));
  assertBleeds(container.querySelector("iframe")!, "unassigned view card");
});

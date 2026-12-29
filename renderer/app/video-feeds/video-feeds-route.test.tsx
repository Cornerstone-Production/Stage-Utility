// video-feeds-route.test.tsx — the Video feeds page: the feed list, the
// Source select swapping the editor's fields, and Delete's usage-then-confirm
// gate before video:removeFeed.
//
// Driven through the REAL route component with the network stood in for — never a
// unit test of the pill/copy mapping in isolation — because the bug each
// guard here is written for is what the PAGE shows or sends, not what a
// helper returns.
//
// NOT covered here, and why: jsdom loads no stylesheet and reports every
// offsetHeight/getBoundingClientRect as zero, so this file proves no layout,
// spacing or the picture's visual framing — only that the right text and
// controls are in the DOM. The live picture (VideoObject) never
// attempts a real WebRTC/HLS session in this environment: jsdom defines
// neither RTCPeerConnection nor MediaSource, so choose-playback.ts's own
// capability check resolves every fixture feed here to "embed" (no network at
// all) or "cant-play" (verdict never reaches the attempt effect) before any
// request would go out, and IntersectionObserver is stubbed to never report
// "on screen" regardless. The picture renders inertly — exactly what
// video-object.test.tsx already drives and asserts on its own.

import { strict as assert } from "node:assert";
import { after, beforeEach, test, type TestContext } from "node:test";

import { fakeNetwork, reply } from "../../../main/services/fixtures/fake-network.js";
import { eventually, installRenderDom, settle } from "../../test-dom.js";
import { DEFAULT_VIDEO_PORTS } from "@main/types/video";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { appProviders } = await import("../../test-fixtures/app-providers.js");
const { render, screen, cleanup, fireEvent, within, act } = await appProviders();
const React = await import("react");
const { VideoFeedsRoute } = await import("./video-feeds-route.js");
const { __resetReplayCacheForTests } = await import("../../lib/api.js");
const { COPIED_LABEL_MS } = await import("./feed-editor.js");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } = await import("@tanstack/react-router");

// VideoState/VideoFeedView are NOT ambient globals (unlike LayoutObject and
// LayoutObjectConfig) — see video-object.test.tsx's own note on this.
type VideoState = import("@main/types/video").VideoState;
type VideoFeedView = import("@main/types/video").VideoFeedView;
type VideoProbeState = import("@main/types/video").VideoProbeState;
type ResiFeedsDTO = import("@main/types/resi").ResiFeedsDTO;

after(teardown);

/** jsdom ships no IntersectionObserver at all; use-on-screen.ts's effect
 *  throws on mount without one. Left permanently non-intersecting on purpose
 *  (never calling its callback) — see the file header on why that is safe. */
class StubIntersectionObserver {
  observe(): void {}
  disconnect(): void {}
  unobserve(): void {}
}
(globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = StubIntersectionObserver;

function embedFeed(overrides: Partial<VideoFeedView> = {}): VideoFeedView {
  return {
    id: "feed-embed",
    name: "Online stream",
    kind: "embed",
    sourceLine: "YouTube or Resi · UC1234567890123456789012",
    source: { kind: "embed", player: "youtube-channel", ref: "UC1234567890123456789012" },
    play: { via: "embed", src: "https://www.youtube.com/embed/live_stream?channel=UC1234567890123456789012" },
    status: { state: "embed" },
    ...overrides,
  };
}

function externalFeed(overrides: Partial<VideoFeedView> = {}): VideoFeedView {
  return {
    id: "feed-external",
    name: "Lobby relay",
    kind: "external",
    sourceLine: "Other address · https://relay.example.org/feed.whep",
    source: { kind: "external", url: "https://relay.example.org/feed.whep" },
    play: { via: "external", url: "https://relay.example.org/feed.whep", protocol: "whep" },
    status: { state: null },
    ...overrides,
  };
}

function pullFeed(overrides: Partial<VideoFeedView> = {}): VideoFeedView {
  return {
    id: "feed-pull",
    name: "Program (IMAG)",
    kind: "pull",
    sourceLine: "Pulled from a device · rtsp://192.0.2.21:8554/stream2",
    source: { kind: "pull", url: "rtsp://192.0.2.21:8554/stream2", username: "" },
    play: { via: "relay", whep: "/video/feed-pull/whep", hls: "/video/feed-pull/index.m3u8" },
    status: { state: "waiting" },
    ...overrides,
  };
}

function pushFeed(overrides: Partial<VideoFeedView> = {}): VideoFeedView {
  return {
    id: "feed-push",
    name: "Stage PTZ",
    kind: "push",
    sourceLine: "The device pushes · SRT",
    source: { kind: "push", protocol: "srt" },
    play: { via: "relay", whep: "/video/feed-push/whep", hls: "/video/feed-push/index.m3u8" },
    status: { state: "waiting" },
    ...overrides,
  };
}

/** The push editor hides the stored password until Show password is pressed; a test that reads the real value presses it first. */
async function showPassword(): Promise<void> {
  fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Show password" })));
  await settle();
}

const TEST_PORTS = DEFAULT_VIDEO_PORTS;

function makeState(feeds: VideoFeedView[], screens: VideoState["screens"] = []): VideoState {
  return { rev: 1, relay: { state: "off" }, kinds: ["embed", "external"], ports: TEST_PORTS, binaryPresent: true, archivePresent: true, feeds, screens };
}

interface FeedResponse {
  status: number;
  body: unknown;
}

interface ServeOptions {
  /** Answers a video:addFeed POST, with the feed it made. No default: a test that
   *  adds a feed says what the server made of it. */
  onAddFeed?: (body: unknown) => FeedResponse;
  /** Answers a video:updateFeed PATCH. Default: 200 with the feed as the state holds it.
   *  May return a Promise, to hold a save open while a push lands. */
  onUpdateFeed?: (id: string, body: unknown) => FeedResponse | Promise<FeedResponse>;
  /** Answers a video:removeFeed DELETE. Default: 200. */
  onRemoveFeed?: () => FeedResponse;
  /** What video:feedUsage reports. Default: two layouts. "fail" rejects. */
  usage?: { viewId: string; name: string }[] | "fail";
  /** Answers a video:pushAddress GET, keyed by feed id and the `?protocol=`
   *  query param the client sends with every one (the protocol preview).
   *  Default: a plain SRT address carrying "testpw".
   *  May return a Promise instead — the stale-response tests hold one
   *  call open on purpose, to prove a LATER request's answer
   *  landing first is not clobbered once the held one finally resolves. */
  onPushAddress?: (id: string, protocol: string) => FeedResponse | Promise<FeedResponse>;
  /** Answers a video:newPushPassword POST, keyed by feed id. Default: the
   *  same address with "rotatedpw" in place of "testpw". May also return a
   *  Promise — same reason as onPushAddress above. */
  onNewPushPassword?: (id: string) => FeedResponse | Promise<FeedResponse>;
  /** The "video" integration's own `enabled` flag, as GET /api/integrations
   *  answers it — the page's switch (useIntegrations()) reads this, never
   *  video:state's own relay.state (see RelaySwitch's own comment: off both
   *  when the switch is off AND when it is on with no relay feed yet).
   *  Default false. */
  videoIntegrationEnabled?: boolean;
  /** Answers GET /api/video/state with a 500, so the page's first read fails. */
  stateFails?: boolean;
  /** Resi is on, and this is what GET /api/resi/feeds answers. Default: off. */
  resi?: ResiFeedsDTO;
  /** What GET /api/video/probe answers — the camera checks. Default: none yet. */
  probe?: VideoProbeState;
}

/** The server for one test: every route the page uses, answering `state` and what `opts` say.
 *  `calls` is every request the page made, in order — the delete-ordering test
 *  depends on it. `show` changes the state the next read answers. */
function serve(t: TestContext, state: VideoState, opts: ServeOptions = {}) {
  let shown = state;
  const idOf = (path: string) => decodeURIComponent(path.split("/")[4]!);
  const answered = (r: FeedResponse) => reply(r.status, r.body);
  const net = fakeNetwork(
    {
      "GET /api/video/state": () => (opts.stateFails ? reply(500, { error: "boom" }) : shown),
      "GET /api/video/probe": () => opts.probe ?? { feeds: {}, at: Date.now() },
      "GET /api/integrations": () => ({
        descriptors: [{ id: "video", kind: "control", label: "Video feeds", description: "Runs the relay that turns encoder and camera streams into video for layouts and Home.", docs: "video-feeds", configSchema: [] }],
        states: [{ id: "video", enabled: opts.videoIntegrationEnabled ?? false, connection: "disconnected", message: null, config: {} }, { id: "resi", enabled: opts.resi !== undefined, connection: "connected", message: null, config: {} }],
      }),
      "GET /api/resi/feeds": () => opts.resi,
      "GET /api/resi/inventory": () => ({ encoders: [{ id: "enc-slate", name: "Slate Encoder" }, { id: "enc-basalt", name: "" }], decoders: [{ id: "ven-juniper", name: "Juniper Room" }] }),
      "POST /api/integrations/video/enabled": (req) => ({ id: "video", enabled: (req.body as { enabled: boolean }).enabled, connection: "disconnected", message: null, config: {} }),
      "GET /api/video/feeds/:id/usage": () => {
        if (opts.usage === "fail") throw new TypeError("fetch failed");
        return { layouts: opts.usage ?? [{ viewId: "v1", name: "Stage confidence" }, { viewId: "v2", name: "Home" }] };
      },
      "POST /api/video/feeds": (req) => {
        if (!opts.onAddFeed) throw new Error("this test did not say what adding a feed answers");
        return answered(opts.onAddFeed(req.body));
      },
      "GET /api/video/feeds/:id/push?protocol": async (req) => {
        const id = idOf(req.path);
        const protocol = req.query.get("protocol")!;
        return answered(
          await (opts.onPushAddress?.(id, protocol) ?? {
            status: 200,
            body: { protocol, address: `srt://192.168.1.50:8890?streamid=publish:${id}:video:testpw`, password: "testpw" },
          }),
        );
      },
      "POST /api/video/feeds/:id/push/new-password": async (req) => {
        const id = idOf(req.path);
        return answered(
          await (opts.onNewPushPassword?.(id) ?? {
            status: 200,
            body: { protocol: "srt", address: `srt://192.168.1.50:8890?streamid=publish:${id}:video:rotatedpw`, password: "rotatedpw", applied: true, kicked: "none" },
          }),
        );
      },
      "PATCH /api/video/feeds/:id": async (req) => {
        const id = idOf(req.path);
        return answered((await opts.onUpdateFeed?.(id, req.body)) ?? { status: 200, body: { feed: shown.feeds.find((f) => f.id === id) } });
      },
      "DELETE /api/video/feeds/:id": () => answered(opts.onRemoveFeed?.() ?? { status: 200, body: { ok: true } }),
    },
    t,
  );
  return {
    calls: net.requests,
    show(next: VideoState) {
      shown = next;
    },
  };
}

/** A real router, one root route rendering the page directly — the page's
 *  own "Change ports in Advanced" link uses `useRouter().navigate()`, which
 *  only WARNS with no provider (unlike `<Link>`, which throws), but a clean
 *  test run has none of these warnings either. */
function mount() {
  const rootRoute = createRootRoute({ component: () => React.createElement(VideoFeedsRoute) });
  const router = createRouter({ routeTree: rootRoute, history: createMemoryHistory({ initialEntries: ["/"] }) });
  return render(React.createElement(RouterProvider, { router } as never));
}

/** After mount(): the page is a spinner until its first read lands, and how many
 *  turns that takes depends on the machine, so wait for the page itself. */
async function pageReady(): Promise<void> {
  await settle();
  await settle();
  await eventually(() => assert.ok(screen.getByRole("heading", { name: "Video feeds" }), "the page never left its spinner"));
}

beforeEach(() => {
  __resetReplayCacheForTests();
});

// A route-level test that the page's switch
// sends integrations:setEnabled with { id: "video", enabled } THROUGH THE
// PAGE — driven against the real route component, the network stood in for and a
// real click, never toggleVideo()/toggleIntegration() called directly as a
// unit. The switch's own visual reflection of `enabled` is relay-status.test.tsx's;
// this is the one thing that file cannot cover — that the PAGE actually
// wires it to the real endpoint with the real id.
test("the switch sends POST /api/integrations/video/enabled with { enabled: true } — through the page, not a component callback", async (t) => {
  const g = serve(t, makeState([]), { videoIntegrationEnabled: false });
  mount();
  await pageReady();

  const sw = await eventually(() => screen.getByRole("switch", { name: "Video feeds on" }));
  assert.equal(sw.getAttribute("aria-checked"), "false", "precondition: the switch starts off");
  fireEvent.click(sw);
  await settle();
  await settle();

  // integrations:setEnabled's channel payload is { id, enabled } — api.ts's
  // own case puts `id` in the URL path and only `{ enabled }` in the body,
  // so the URL is what proves "video" reached the real endpoint at all.
  const call = g.calls.find((c) => c.method === "POST" && c.url.endsWith("/api/integrations/video/enabled"));
  assert.ok(call, `no POST to /api/integrations/video/enabled — calls were: ${JSON.stringify(g.calls.map((c) => `${c.method} ${c.url}`))}`);
  assert.deepEqual(call!.body, { enabled: true });
});

test("both feeds render, the embed row's pill names its player, the external row has none, and Source swaps the editor's fields", async (t) => {
  serve(t, makeState([embedFeed(), externalFeed()]));
  const { container } = mount();
  await pageReady();

  // "Online stream" (the embed feed, selected by default) renders twice —
  // once in the list row, once as the editor's own heading — so this checks
  // presence rather than a single match.
  assert.ok(screen.getAllByText("Online stream").length > 0, "expected the embed feed's name in the list");
  assert.ok(screen.getByText("Lobby relay"), "expected the external feed's name in the list");
  assert.ok(screen.getByText("Live on YouTube"), "expected the embed row's pill to name its player");

  // The external row shows NO pill (main/types/video.ts: an external
  // feed's health is never reported, so its status.state is always null).
  // None of the OTHER pill copy leaked out either — every one of these is a
  // distinct full string from "Live on YouTube", so a false positive here
  // would mean a pill rendered somewhere it should not have.
  for (const text of ["Live", "Live, delayed", "Standby", "Waiting for source", "Offline"]) {
    assert.equal(screen.queryByText(text), null, `did not expect "${text}" to appear anywhere on the page`);
  }

  // The embed feed sorts first (feeds[0]) and is selected by default, so
  // its editor is already showing — the external field must NOT be present
  // yet, or switching would prove nothing.
  assert.equal(
    screen.queryByText("WebRTC (WHEP) or HLS address"),
    null,
    "expected no external field before the Source select is changed",
  );

  const sourceSelect = container.querySelector('select[aria-label="Source"]');
  assert.ok(sourceSelect, "expected a Source select in the editor");
  fireEvent.change(sourceSelect!, { target: { value: "external" } });
  await settle();

  assert.ok(
    screen.getByText("WebRTC (WHEP) or HLS address"),
    "expected the external field to appear once Source is switched to it",
  );
});

test("\"On N screens\" counts DISTINCT outputIds reporting a feed, never raw screens entries, and only for that feed", async (t) => {
  const program = pullFeed({ id: "feed-pull", name: "Program (IMAG)", status: { state: "live" } });
  const ptz = pushFeed({ id: "feed-push", name: "Stage PTZ", status: { state: "waiting" } });
  serve(
    t,
    makeState([program, ptz], [
      { outputId: "display-1", feedId: "feed-pull", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 0, decodedInWindow: 100, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: null, laggingEpisode: null },
      { outputId: "display-2", feedId: "feed-pull", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 0, decodedInWindow: 100, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: null, laggingEpisode: null },
      // A third entry for feed-pull naming the SAME outputId as the first —
      // never a shape the real server produces (PlaybackHealth holds one
      // entry per outputId+feedId pair), but exactly what tells "count
      // distinct outputIds" apart from "count entries": a raw-length count
      // would read 3, not 2.
      { outputId: "display-1", feedId: "feed-pull", via: "hls", struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 0, decodedInWindow: 50, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: null, laggingEpisode: null },
      { outputId: "display-3", feedId: "feed-push", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 0, decodedInWindow: 100, stallsInWindow: 0, width: 1920, height: 1080, reportedAt: Date.now(), episode: null, laggingEpisode: null },
    ]),
  );
  mount();
  await pageReady();

  assert.ok(screen.getByText("On 2 screens"), "feed-pull is reported by two distinct outputIds");
  assert.ok(screen.getByText("On 1 screen"), "feed-push is reported by one — singular, not \"1 screens\"");
});

test("\"On N screens\" shows for an external feed too — a screen's own playback is a real measure whatever the source", async (t) => {
  const relay = externalFeed({ id: "feed-external", name: "Lobby relay" });
  serve(
    t,
    makeState([relay], [
      { outputId: "display-1", feedId: "feed-external", via: "webrtc", struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 0, decodedInWindow: 100, stallsInWindow: 0, width: 1280, height: 720, reportedAt: Date.now(), episode: null, laggingEpisode: null },
    ]),
  );
  mount();
  await pageReady();

  assert.ok(screen.getByText("On 1 screen"), "an external feed's own screens count must show just like a relay feed's");
});

test("Delete calls video:feedUsage BEFORE video:removeFeed, and the confirmation names the layouts", async (t) => {
  const g = serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]));
  mount();
  await pageReady();

  const del = screen.getByRole("button", { name: "Delete feed" });
  // The editor reads usage once on its own, for its used-by line. What is
  // asserted here is the read Delete makes, after the click.
  const before = g.calls.length;
  fireEvent.click(del);
  await settle();
  await settle();

  // The usage read must have happened, and the confirm must be open with
  // the layouts named — all BEFORE any DELETE request goes out.
  const usageIndex = g.calls.findIndex((c, i) => i >= before && c.method === "GET" && /\/usage$/.test(c.url));
  assert.notEqual(usageIndex, -1, "expected Delete to make a video:feedUsage request");
  assert.equal(
    g.calls.some((c) => c.method === "DELETE"),
    false,
    "video:removeFeed must not fire before the confirm is answered",
  );
  assert.ok(
    within(screen.getByRole("alertdialog")).getByText("Used by 2 layouts: Stage confidence, Home."),
    "expected the confirmation to name the layouts video:feedUsage reported",
  );

  const confirmDelete = screen.getByRole("button", { name: "Delete" });
  fireEvent.click(confirmDelete);
  await settle();
  await settle();

  const removeIndex = g.calls.findIndex((c) => c.method === "DELETE");
  assert.notEqual(removeIndex, -1, "expected video:removeFeed to fire once the confirm is answered");
  assert.ok(usageIndex < removeIndex, "video:feedUsage must fire BEFORE video:removeFeed");
});

test("cancelling the delete confirmation never calls video:removeFeed", async (t) => {
  const g = serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]));
  mount();
  await pageReady();

  fireEvent.click(screen.getByRole("button", { name: "Delete feed" }));
  await settle();
  await settle();

  // Two "Cancel" buttons are on screen at this point — the editor's own,
  // and the confirm dialog's — so this picks the LAST, which is the
  // dialog's: AlertDialogPrimitive.Portal appends its content at the end
  // of <body>, after the app root.
  const cancelButtons = screen.getAllByRole("button", { name: "Cancel" });
  fireEvent.click(cancelButtons[cancelButtons.length - 1]!);
  await settle();
  await settle();

  assert.equal(
    g.calls.some((c) => c.method === "DELETE"),
    false,
    "video:removeFeed must not fire when the confirm is dismissed",
  );
});

test("a refused save shows the server's error text under the buttons, and nothing reads as saved", async (t) => {
  const g = serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), {
    onUpdateFeed: () => ({ status: 400, body: { error: "Name must be 1–60 characters." } }),
  });
  const { container } = mount();
  await pageReady();

  const nameInput = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  assert.ok(nameInput, "expected a Name input");
  fireEvent.change(nameInput, { target: { value: "x".repeat(61) } });

  const saveButton = screen.getByRole("button", { name: "Save" });
  fireEvent.click(saveButton);
  await settle();
  await settle();

  const errorEl = screen.getByText("Name must be 1–60 characters.");
  assert.ok(errorEl, "expected the server's refusal text on the page");
  assert.ok(
    saveButton.compareDocumentPosition(errorEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    "expected the error to render AFTER (below) the Save/Cancel/Delete row",
  );

  // Nothing reads as saved: video:state was never re-read (no push in this
  // environment either — EventSource is a no-op stub), so the list still
  // shows the feed's ORIGINAL, unsaved-over name.
  // "Program (IMAG)" renders twice — the list row, and the editor's own
  // heading (which reads the ORIGINAL feed prop, never the local draft) —
  // so this checks presence rather than a single match.
  assert.ok(
    screen.getAllByText("Program (IMAG)").length > 0,
    "expected the list to still show the feed's original name",
  );
  assert.equal(
    screen.getByRole("button", { name: "Save" }).textContent,
    "Save",
    'expected Save to have settled back from "Saving…", not stay stuck',
  );
  assert.equal(
    g.calls.some((c) => c.method === "POST" && c.url.endsWith("/api/video/feeds")),
    false,
    "expected video:updateFeed (a PATCH), not video:addFeed — this feed already exists",
  );
});

test("Add feed then Save calls video:addFeed with the form's name and source", async (t) => {
  const g = serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), {
    onAddFeed: () => ({
      status: 201,
      body: {
        feed: embedFeed({
          id: "feed-new",
          name: "New feed",
          source: { kind: "embed", player: "youtube-channel", ref: "UC1234567890123456789012" },
        }),
      },
    }),
  });
  const { container } = mount();
  await pageReady();

  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();

  fireEvent.change(container.querySelector('input[aria-label="Name"]') as HTMLInputElement, { target: { value: "New feed" } });
  const channelInput = container.querySelector('input[aria-label="Channel"]') as HTMLInputElement;
  assert.ok(channelInput, "expected the embed Channel field on a fresh draft (kinds[0] is \"embed\")");
  fireEvent.change(channelInput, { target: { value: "UC1234567890123456789012" } });

  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();

  const addCall = g.calls.find((c) => c.method === "POST" && c.url.endsWith("/api/video/feeds"));
  assert.ok(addCall, "expected a video:addFeed request");
  assert.deepEqual(
    addCall!.body,
    { name: "New feed", source: { kind: "embed", player: "youtube-channel", ref: "UC1234567890123456789012" } },
    "expected the request body to carry the form's own name and source, not a placeholder",
  );
});

test("the just-saved feed stays selected until the pushed list contains it — the editor never flips to another feed", async (t) => {
  serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), {
    onAddFeed: () => ({
      status: 201,
      body: {
        feed: embedFeed({
          id: "feed-new",
          name: "Online stream",
          source: { kind: "embed", player: "youtube-channel", ref: "UC9876543210987654321098" },
        }),
      },
    }),
  });
  const { container } = mount();
  await pageReady();

  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();

  fireEvent.change(container.querySelector('input[aria-label="Name"]') as HTMLInputElement, { target: { value: "Online stream" } });
  const channelInput = container.querySelector('input[aria-label="Channel"]') as HTMLInputElement;
  fireEvent.change(channelInput, { target: { value: "UC9876543210987654321098" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();

  // The served video:state NEVER includes "feed-new" — there is no real SSE
  // push in this environment (EventSource is a no-op stub) — so this is the
  // strongest form of the regression: the list truly never catches up
  // during the test, and the editor must still show the feed Save's own
  // response returned, never fall back to feeds[0] ("Program (IMAG)").
  const nameInput = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  assert.equal(nameInput.value, "Online stream", "expected the editor to keep showing the just-saved feed");
});

test("Cancel while creating a new feed returns to the previously selected feed", async (t) => {
  serve(
    t,
    makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" }), externalFeed({ id: "feed-2", name: "Lobby relay" })]),
  );
  const { container } = mount();
  await pageReady();

  // feed-1 is selected by default (feeds[0]) — explicitly select feed-2 so
  // this proves Cancel restores the ACTUAL previous selection, not just a
  // fallback to whichever feed happens to be first in the list.
  fireEvent.click(screen.getByText("Lobby relay"));
  await settle();
  let nameInput = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  assert.equal(nameInput.value, "Lobby relay", "expected feed-2 selected before starting a new feed");

  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();
  nameInput = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  assert.equal(nameInput.value, "", "expected a blank draft after Add feed");

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await settle();

  nameInput = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  assert.equal(
    nameInput.value,
    "Lobby relay",
    "expected Cancel to return to feed-2 (exiting new-feed mode), not stay on a blank draft or fall back to feed-1",
  );
});

test("a Delete the server refuses shows its error, and the feed stays", async (t) => {
  serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), {
    onRemoveFeed: () => ({ status: 500, body: { error: "The feed store could not be written." } }),
  });
  mount();
  await pageReady();
  fireEvent.click(screen.getByRole("button", { name: "Delete feed" }));
  await settle();
  fireEvent.click(await eventually(() => screen.getByRole("button", { name: "Delete" })));
  await settle();
  await eventually(() => assert.equal(!!screen.queryByText("The feed store could not be written."), true, "a refused delete must say why"));
  assert.equal(screen.getAllByText("Program (IMAG)").length > 0, true);
});

// The shell's top bar already draws the page's name as its h1 (page-title.tsx);
// the card's own heading is a level below, as sibling pages' cards are.
test("the card's heading is a level 2: the page has one h1, the shell's", async (t) => {
  serve(t, makeState([]));
  const { container } = mount();
  await pageReady();
  assert.equal(container.querySelectorAll("h1").length, 0, "the page drew a second h1 beside the shell's");
  assert.equal(!!screen.queryByRole("heading", { level: 2, name: "Video feeds" }), true);
});

test("the Source dropdown offers exactly the kinds video:state reports", async (t) => {
  const g = serve(t, makeState([externalFeed()]));
  for (const kinds of [["embed", "external"], ["external"]] as const) {
    g.show({ ...makeState([externalFeed()]), kinds: [...kinds] });
    const { container } = mount();
    await pageReady();
    const select = container.querySelector('select[aria-label="Source"]') as HTMLSelectElement | null;
    assert.equal(!!select, true, "expected a Source select");
    const offered = [...select!.querySelectorAll("option")].map((o) => o.getAttribute("value"));
    assert.deepEqual(offered, [...kinds], `kinds ${kinds.join(",")}`);
    cleanup();
    __resetReplayCacheForTests();
  }
});

test("one layout is \"1 layout\", not \"1 layouts\"", async (t) => {
  serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), {
    usage: [{ viewId: "v1", name: "Stage confidence" }],
  });
  mount();
  await pageReady();
  fireEvent.click(screen.getByRole("button", { name: "Delete feed" }));
  await settle();
  await settle();
  assert.equal(!!within(screen.getByRole("alertdialog")).queryByText("Used by 1 layout: Stage confidence."), true);
});

test("after a rename the editor's heading shows the new name before any push arrives", async (t) => {
  serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), {
    onUpdateFeed: (id, body) => ({
      status: 200,
      body: { feed: embedFeed({ id, name: (body as { patch: { name: string } }).patch?.name ?? (body as { name: string }).name }) },
    }),
  });
  const { container } = mount();
  await pageReady();
  const nameInput = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "Main program" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();
  // No push arrives in this environment (EventSource is a no-op stub), so
  // the list still carries the old name: the heading must not.
  assert.equal(!!screen.queryByRole("heading", { name: "Main program" }), true, "the heading still shows the name from before the save");
});

test("a save answered after another window's newer change was pushed leaves the newer one on screen", async (t) => {
  // video:addFeed and video:updateFeed push video:state before they answer, so
  // another window's rename can be pushed between this save's push and its
  // answer. The answer is older than that push and must not paint over it.
  let answer!: () => void;
  const held = new Promise<void>((r) => (answer = r));
  serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), {
    onUpdateFeed: async (id) => {
      await held;
      return { status: 200, body: { feed: embedFeed({ id, name: "Main program" }) } };
    },
  });
  try {
    const { container } = mount();
    await pageReady();
    const nameInput = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Main program" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();
    await act(async () => {
      FakeEventSource.last!.push("video:state", { ...makeState([embedFeed({ id: "feed-1", name: "Main program" })]), rev: 2 });
      FakeEventSource.last!.push("video:state", { ...makeState([embedFeed({ id: "feed-1", name: "Their name" })]), rev: 3 });
    });
    await act(async () => answer());
    await settle();
    assert.equal(!!screen.queryByRole("heading", { name: "Their name" }), true, "the save's answer painted over the newer push");
  } finally {
    answer();
  }
});

test("the embed callout names the player: YouTube's delay for YouTube, Resi's own sentence for Resi", async (t) => {
  serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]));
  const { container } = mount();
  await pageReady();
  const editor = within(screen.getByRole("complementary", { name: "Feed settings" }));
  assert.equal(!!editor.queryByText(/Plays in YouTube's own player, 5 to 15 seconds behind/), true);

  const player = container.querySelector('select[aria-label="Player"]') as HTMLSelectElement;
  fireEvent.change(player, { target: { value: "resi" } });
  await settle();
  assert.equal(!!editor.queryByText("Plays in Resi's own player. Good for a lobby, not for the stage."), true);
  assert.equal(!!editor.queryByText(/YouTube's own player/), false, "a Resi player must not be described as YouTube's");
});

// ── the layout the approved design specifies, as far as text can show it ────
//
// Widths, stacking and the pane proportions are CSS, and jsdom loads no
// stylesheet: those were checked in Chromium against the approved design
// (the one-card, wide-list, narrow-editor layout). What follows is what the
// DOM can prove.

test("each row says how its feed plays", async (t) => {
  serve(t, makeState([embedFeed(), embedFeed({ id: "resi", name: "Resi lobby", source: { kind: "embed", player: "resi", ref: "https://control.resi.io/webplayer/video.html?id=1" } }), externalFeed()]));
  mount();
  await pageReady();
  assert.equal(!!screen.queryByText("Plays in YouTube's own player · 5 to 15 s behind"), true);
  assert.equal(!!screen.queryByText("Plays in Resi's own player"), true);
  assert.equal(!!screen.queryByText("WebRTC, played as given"), true);
  assert.equal(!!screen.queryByText("Stage Utility cannot see whether its source is live"), true);
  assert.equal(!!screen.queryByText("Other address · https://relay.example.org/feed.whep"), true, "the source line is shown as the server built it");
});

test("a delayed relay row's meta line says \"a few seconds behind\", never a figure nothing computes; a live row still says \"under 1 s behind\"", async (t) => {
  serve(t, {
    ...makeState([
      pushFeed({ id: "feed-live", name: "Live push", status: { state: "live", width: 1920, height: 1080 } }),
      pullFeed({ id: "feed-delayed", name: "Delayed pull", status: { state: "delayed", delayedBecause: "b-frames" } }),
    ]),
    kinds: ALL_KINDS,
  });
  mount();
  await pageReady();
  assert.equal(!!screen.queryByText("WebRTC · under 1 s behind"), true, "expected the design's own live text, unchanged");
  assert.equal(!!screen.queryByText("HLS · a few seconds behind"), true);
  assert.equal(!!screen.queryByText(/about 4 s/), false, "a specific figure nothing in this pipeline computes must never appear");
});

test("the editor says which layouts use the selected feed", async (t) => {
  serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]));
  mount();
  // The usage line is a second read, behind the one that draws the editor.
  await eventually(() => {
    const editor = within(screen.getByRole("complementary", { name: "Feed settings" }));
    assert.equal(!!editor.queryByText("Used by 2 layouts: Stage confidence, Home."), true);
  });
});

test("a failed usage read says so, never that the feed is unused", async (t) => {
  const g = serve(t, makeState([embedFeed({ id: "feed-1", name: "Program (IMAG)" })]), { usage: "fail" });
  mount();
  const editor = within(await eventually(() => screen.getByRole("complementary", { name: "Feed settings" })));
  await eventually(() => assert.equal(!!editor.queryByText("Couldn't read which layouts use this feed."), true));
  assert.equal(!!editor.queryByText(/Not used by any layout/), false);
  await eventually(() =>
    assert.equal(
      g.calls.some((c) => c.method === "POST" && c.url.endsWith("/api/log/client")),
      true,
      "the failed read must reach /log",
    ),
  );
});

test("a field's description sits under its control, not beside its label", async (t) => {
  serve(t, makeState([embedFeed()]));
  const { container } = mount();
  await pageReady();
  const input = container.querySelector('input[aria-label="Name"]')!;
  const description = screen.getByText("What layouts and Home show. Renaming keeps every layout using it.");
  assert.ok(input.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING, "the Name description must follow its input");
});

const ALL_KINDS: VideoState["kinds"] = ["pull", "push", "embed", "external"];

/** A real updateFeed response never carries the PATCH body's own `password`
 *  key back — that field is write-only. Used by the fixture `onUpdateFeed`
 *  callbacks below so a fake response is shaped the same way. */
function echoUpdate(id: string, body: unknown): { feed: VideoFeedView } {
  const { password: _password, ...rest } = body as Record<string, unknown>;
  return { feed: pullFeed({ id, ...(rest as Partial<VideoFeedView>) }) };
}

test("a pull feed's Address, Username and password fields render, the Magewell callout shows, and Save carries the new address/username with no password when untouched", async (t) => {
  const g = serve(
    t,
    { ...makeState([pullFeed()]), kinds: ALL_KINDS },
    { onUpdateFeed: (id, body) => ({ status: 200, body: echoUpdate(id, body) }) },
  );
  const { container } = mount();
  await pageReady();

  const address = container.querySelector('input[aria-label="Address"]') as HTMLInputElement;
  assert.equal(address.value, "rtsp://192.0.2.21:8554/stream2");
  const username = container.querySelector('input[aria-label="Username"]') as HTMLInputElement;
  assert.equal(username.value, "");
  const password = container.querySelector('input[aria-label="Password"]') as HTMLInputElement;
  assert.equal(password.value, "", "a stored password is never sent to the client");
  assert.equal(screen.queryByText(/Magewell Ultra Stream/), null, "the Magewell hint box is gone");

  fireEvent.change(address, { target: { value: "rtsp://192.0.2.99:8554/stream9" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();

  const patch = g.calls.find((c) => c.method === "PATCH");
  assert.ok(patch, "expected a video:updateFeed request");
  assert.deepEqual(
    patch!.body,
    {
      name: "Program (IMAG)",
      source: { kind: "pull", url: "rtsp://192.0.2.99:8554/stream9", username: "" },
      audioConversion: "auto",
      audioSourceUrl: "",
    },
    "an untouched password field must not send a password key at all",
  );
});

test("the audio setting and address save with the feed, and the editor says what the feed's audio is", async (t) => {
  const g = serve(
    t,
    { ...makeState([pullFeed({ audio: { state: "converted", listenPath: "program-imag-listen" }, audioConversion: "auto", audioSourceUrl: "" })]), kinds: ALL_KINDS },
    { onUpdateFeed: (id, body) => ({ status: 200, body: echoUpdate(id, body) }) },
  );
  const { container } = mount();
  await pageReady();
  assert.match(screen.getByTestId("audio-status").textContent ?? "", /converted to Opus on this server/);

  fireEvent.change(container.querySelector('input[aria-label="Audio source address"]') as HTMLInputElement, {
    target: { value: " http://192.0.2.28/0.ts " },
  });
  fireEvent.change(container.querySelector('select[aria-label="Audio conversion"]') as HTMLSelectElement, { target: { value: "always" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();

  const patch = g.calls.find((c) => c.method === "PATCH");
  assert.ok(patch, "expected a video:updateFeed request");
  const body = patch!.body as Record<string, unknown>;
  assert.equal(body.audioConversion, "always");
  assert.equal(body.audioSourceUrl, "http://192.0.2.28/0.ts");
});

test("an unavailable feed shows the reason beside the setting", async (t) => {
  serve(
    t,
    { ...makeState([pullFeed({ audio: { state: "unavailable", reason: "ffmpeg is not installed on this server" } })]), kinds: ALL_KINDS },
    {},
  );
  mount();
  await pageReady();
  assert.equal(screen.getByTestId("audio-status").textContent, "Audio unavailable: ffmpeg is not installed on this server.");
});

test("an SRT address says a passphrase only, 10 to 80 plain ASCII characters, and no username; an RTSP one does not", async (t) => {
  serve(t, { ...makeState([pullFeed()]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();
  const hint = () => screen.queryByText("SRT takes a passphrase only: 10 to 80 plain letters, digits, spaces and punctuation. Leave Username empty and put it in Password.");
  assert.equal(!!hint(), false, "an RTSP address has a username and password like any other");
  const address = container.querySelector('input[aria-label="Address"]') as HTMLInputElement;
  fireEvent.change(address, { target: { value: "srt://192.0.2.30:9000?streamid=cam" } });
  await settle();
  assert.equal(!!hint(), true, "expected the SRT hint for an srt:// address");
});

test("typing a pull password then clearing it back to empty still sends password: \"\" — the field is TOUCHED, not merely blank", async (t) => {
  const g = serve(
    t,
    { ...makeState([pullFeed()]), kinds: ALL_KINDS },
    { onUpdateFeed: (id, body) => ({ status: 200, body: echoUpdate(id, body) }) },
  );
  const { container } = mount();
  await pageReady();

  const password = container.querySelector('input[aria-label="Password"]') as HTMLInputElement;
  fireEvent.change(password, { target: { value: "temp" } });
  fireEvent.change(password, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();

  const patch = g.calls.find((c) => c.method === "PATCH");
  assert.ok(patch, "expected a video:updateFeed request");
  assert.equal((patch!.body as { password?: string }).password, "", 'expected password: "" once the field was touched, even though it ends up blank');
});

test("a push feed's segmented control, address and password load, and New password rotates both", async (t) => {
  const g = serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  mount();
  await pageReady();

  assert.ok(screen.getByRole("group", { name: "How it connects" }), "expected the protocol segmented control");
  const srtButton = screen.getByRole("button", { name: "SRT" });
  assert.equal(srtButton.getAttribute("aria-pressed"), "true", "expected SRT pressed for this feed's saved protocol");

  assert.ok(await eventually(() => screen.getByText("The password is part of the address. Anything that pushes without it is refused.")));
  await showPassword();
  const addressInput = screen.getByLabelText("Paste this into the device") as HTMLInputElement;
  assert.ok(addressInput.value.includes("testpw"), addressInput.value);
  const passwordInput = screen.getByLabelText("Password") as HTMLInputElement;
  assert.equal(passwordInput.value, "testpw");

  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  await settle();

  const rotatedAddress = screen.getByLabelText("Paste this into the device") as HTMLInputElement;
  assert.ok(rotatedAddress.value.includes("rotatedpw"), rotatedAddress.value);
  const rotatedPassword = screen.getByLabelText("Password") as HTMLInputElement;
  assert.equal(rotatedPassword.value, "rotatedpw");

  const rotateCall = g.calls.find((c) => c.method === "POST" && /\/push\/new-password$/.test(c.url));
  assert.ok(rotateCall, "expected a video:newPushPassword POST");
});

// What these four cover, and what they cannot: the stored push password is
// hidden until Show password is pressed, in its own field AND inside the SRT
// address. They read input values (what the operator would see in the field),
// since the real value must not be in the DOM while hidden. The mask's look
// (mono face, spacing in the side pane) is a stylesheet matter jsdom does not
// load; it was checked in a browser instead.
const MASKED_ADDRESS = "srt://192.168.1.50:8890?streamid=publish:feed-push:video:••••••••";

function stubClipboard(): { written: string[]; restore: () => void } {
  const written: string[] = [];
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: async (t: string) => {
        written.push(t);
      },
    },
    configurable: true,
  });
  return {
    written,
    restore() {
      delete (window as { isSecureContext?: unknown }).isSecureContext;
      delete (navigator as { clipboard?: unknown }).clipboard;
    },
  };
}

test("a push feed's password is masked by default, in its own field and inside the SRT address, and never in the DOM", async (t) => {
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();
  await eventually(() => screen.getByRole("button", { name: "Show password" }));

  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "••••••••");
  assert.equal((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, MASKED_ADDRESS);
  assert.equal(screen.getByRole("button", { name: "Show password" }).getAttribute("aria-pressed"), "false");
  const everyInputValue = [...container.querySelectorAll("input")].map((i) => (i as HTMLInputElement).value).join("\n");
  assert.ok(!everyInputValue.includes("testpw"), "the real password is in an input while hidden");
  assert.ok(!(document.body.textContent ?? "").includes("testpw"), "the real password is in the page text while hidden");
});

test("Show password reveals the password and the address, Hide password masks them again", async (t) => {
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  mount();
  await pageReady();
  await showPassword();

  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "testpw");
  assert.equal(
    (screen.getByLabelText("Paste this into the device") as HTMLInputElement).value,
    "srt://192.168.1.50:8890?streamid=publish:feed-push:video:testpw",
  );
  const hide = screen.getByRole("button", { name: "Hide password" });
  assert.equal(hide.getAttribute("aria-pressed"), "true");

  fireEvent.click(hide);
  await settle();
  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "••••••••");
  assert.equal((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, MASKED_ADDRESS);
});

test("Copy and Copy password put the REAL address and password on the clipboard while both stay masked", async (t) => {
  const clip = stubClipboard();
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  try {
    mount();
    await pageReady();
    await eventually(() => screen.getByRole("button", { name: "Show password" }));

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await settle();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Copy password" }));
    await settle();
    await settle();

    assert.deepEqual(clip.written, ["srt://192.168.1.50:8890?streamid=publish:feed-push:video:testpw", "testpw"]);
    assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "••••••••", "copying must not reveal the password");
    assert.equal((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, MASKED_ADDRESS);
  } finally {
    clip.restore();
  }
});

test("the password is hidden again when the editor closes or another feed is opened", async (t) => {
  serve(t, { ...makeState([pushFeed(), pushFeed({ id: "feed-push-2", name: "Lobby PTZ" })]), kinds: ALL_KINDS });
  const first = mount();
  await pageReady();
  await showPassword();
  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "testpw");

  fireEvent.click(screen.getByText("Lobby PTZ"));
  await settle();
  await eventually(() => screen.getByRole("button", { name: "Show password" }));
  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "••••••••", "another feed opened with the password still shown");

  await showPassword();
  first.unmount();
  cleanup();
  mount();
  await pageReady();
  await eventually(() => screen.getByRole("button", { name: "Show password" }));
  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "••••••••", "the editor reopened with the password still shown");
});

test("WHIP's description names OBS's Bearer Token, switching from SRT/RTMP's password-in-the-address sentence", async (t) => {
  serve(
    t,
    {
      ...makeState([pushFeed({ id: "feed-whip", name: "OBS", source: { kind: "push", protocol: "whip" } })]),
      kinds: ALL_KINDS,
    },
    {
      onPushAddress: (id) => ({
        status: 200,
        body: { protocol: "whip", address: `http://192.168.1.50:8788/video/${id}/whip`, password: "video:testpw" },
      }),
    },
  );
  mount();
  await pageReady();
  assert.ok(await eventually(() => screen.getByText(/Use the password below as the Bearer Token/)));
  assert.equal(screen.queryByText("The password is part of the address. Anything that pushes without it is refused."), null);
});

test("a brand new push draft shows a note to save first, and never requests a push address for an unsaved feed", async (t) => {
  const g = serve(t, { ...makeState([embedFeed({ id: "feed-1" })]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();

  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();
  const sourceSelect = container.querySelector('select[aria-label="Source"]') as HTMLSelectElement;
  fireEvent.change(sourceSelect, { target: { value: "push" } });
  await settle();

  assert.ok(screen.getByText("Save this feed to get its address and password."));
  assert.equal(
    g.calls.some((c) => c.method === "GET" && /\/push$/.test(c.url)),
    false,
    "must never ask for a push address before the feed has been saved",
  );
});

test("Copy falls back to selecting the address and prompting Ctrl+C/Cmd+C — jsdom has no navigator.clipboard, the same as Stage Utility's own plain-HTTP LAN deployment", async (t) => {
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  mount();
  await pageReady();

  const addressInput = (await eventually(() => screen.getByLabelText("Paste this into the device"))) as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await settle();

  assert.ok(screen.getByText("Press Ctrl+C / Cmd+C to copy"));
  assert.equal(addressInput.selectionStart, 0);
  assert.equal(addressInput.selectionEnd, addressInput.value.length, "expected the whole address selected");
});

// The shared B-frames sentence (b-frames-copy.ts), verbatim.
const WHIP_HINT = "OBS is sending B-frames, so screens get this feed a few seconds late. Turn them off for under-a-second playback.";
const DEVICE_HINT = "The device is sending B-frames, so screens get this feed a few seconds late. Turn them off on the device for under-a-second playback.";

test("a push feed set to WHIP shows the OBS-specific callout and list hint; a pull feed (never necessarily OBS) shows the generic device wording instead, in the SAME two places; a live feed shows neither", async (t) => {
  const g = serve(t, {
    ...makeState([pushFeed({ id: "feed-whip-delayed", name: "OBS delayed", source: { kind: "push", protocol: "whip" }, status: { state: "delayed", delayedBecause: "b-frames" } })]),
    kinds: ALL_KINDS,
  });
  mount();
  await pageReady();
  // Scoped to the editor pane and the list row SEPARATELY — both carry the
  // shared sentence at once here (there is only one feed, selected), so a
  // regression in either location alone must still fail its own assertion.
  const asideText = screen.getByLabelText("Feed settings").textContent ?? "";
  assert.ok(asideText.includes("Delayed a few seconds."), "expected the design's headline");
  assert.ok(asideText.includes(WHIP_HINT), "expected the shared WHIP sentence in the callout");
  assert.ok(asideText.includes("In OBS: Settings, Output, Streaming, set Profile to baseline, or Keyframe interval 1 s with B-frames 0."), "expected the OBS-specific fix sentence");

  // "OBS delayed" names both the list row AND the editor's own <h2> for the
  // selected feed — only the row's own copy has a <button> ancestor.
  const row = screen.getAllByText("OBS delayed").map((el) => el.closest("button")).find((b) => b !== null);
  assert.ok(row);
  const rowText = row!.textContent ?? "";
  assert.ok(rowText.includes(WHIP_HINT), "expected the SAME shared sentence in the list row's own hint");
  assert.equal(rowText.includes("In OBS:"), false, "the list row's hint must not carry the OBS fix instructions — only the callout does");

  g.show({
    ...makeState([pullFeed({ name: "Pull delayed", status: { state: "delayed", delayedBecause: "b-frames" } })]),
    kinds: ALL_KINDS,
  });
  cleanup();
  __resetReplayCacheForTests();
  mount();
  await pageReady();
  const pullAside = screen.getByLabelText("Feed settings").textContent ?? "";
  assert.ok(pullAside.includes(DEVICE_HINT), "expected \"The device\", never OBS, for a pull feed");
  assert.equal(pullAside.includes("OBS is sending"), false, "a pull feed must never be called OBS");
  assert.equal(pullAside.includes("Keyframe interval"), false, "the OBS-specific Settings path must not appear for a non-WHIP feed");

  const pullRow = screen.getAllByText("Pull delayed").map((el) => el.closest("button")).find((b) => b !== null);
  assert.ok(pullRow);
  assert.ok((pullRow!.textContent ?? "").includes(DEVICE_HINT), "expected the same device sentence in the list row's own hint");

  g.show({
    ...makeState([pullFeed({ status: { state: "live" } })]),
    kinds: ALL_KINDS,
  });
  cleanup();
  __resetReplayCacheForTests();
  mount();
  await pageReady();
  assert.equal(screen.queryByText(/Delayed a few seconds/), null, "a live feed must show no delay warning");
});

test("a pull feed with a stored password shows \"A password is saved\" with a Clear button, which sends password: \"\" immediately", async (t) => {
  const g = serve(
    t,
    { ...makeState([pullFeed({ hasPassword: true })]), kinds: ALL_KINDS },
    { onUpdateFeed: (id, body) => ({ status: 200, body: echoUpdate(id, body) }) },
  );
  mount();
  await pageReady();

  assert.ok(screen.getByText("A password is saved. Type to replace it, or clear it."));
  const clear = screen.getByRole("button", { name: "Clear" });
  fireEvent.click(clear);
  await settle();
  await settle();

  const patch = g.calls.find((c) => c.method === "PATCH");
  assert.ok(patch, "expected Clear to send a PATCH immediately, not wait for Save");
  assert.deepEqual(patch!.body, { password: "" });
});

test("typing into the pull Password field hides the \"password is saved\" message and the Clear button", async (t) => {
  serve(t, { ...makeState([pullFeed({ hasPassword: true })]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();
  assert.ok(screen.getByText("A password is saved. Type to replace it, or clear it."));

  const password = container.querySelector('input[aria-label="Password"]') as HTMLInputElement;
  fireEvent.change(password, { target: { value: "new-one" } });
  await settle();

  assert.equal(screen.queryByText("A password is saved. Type to replace it, or clear it."), null);
  assert.equal(screen.queryByRole("button", { name: "Clear" }), null);
});

test("a pull feed with no stored password shows neither the message nor Clear", async (t) => {
  serve(t, { ...makeState([pullFeed({ hasPassword: false })]), kinds: ALL_KINDS });
  mount();
  await pageReady();
  assert.equal(screen.queryByText(/A password is saved/), null);
  assert.equal(screen.queryByRole("button", { name: "Clear" }), null);
});

test("a failed rotation keeps the address and password fields visible, shows the error, and New password stays pressable", async (t) => {
  let attempt = 0;
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onNewPushPassword: () => {
        attempt++;
        if (attempt === 1) return { status: 500, body: { error: "The relay could not be reached." } };
        return { status: 200, body: { protocol: "srt", address: "srt://192.168.1.50:8890?streamid=publish:feed-push:video:secondpw", password: "secondpw", applied: true, kicked: "none" } };
      },
    },
  );
  mount();
  await pageReady();

  await showPassword();
  const before = (await eventually(() => screen.getByLabelText("Paste this into the device"))) as HTMLInputElement;
  assert.ok(before.value.includes("testpw"));

  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  await settle();

  assert.ok(screen.getByText("The relay could not be reached."), "expected the error to show");
  const stillThere = screen.getByLabelText("Paste this into the device") as HTMLInputElement;
  assert.ok(stillThere.value.includes("testpw"), "the address must stay visible, unchanged, after a failed rotation");
  const retryButton = screen.getByRole("button", { name: "New password" });
  assert.equal((retryButton as HTMLButtonElement).disabled, false, "New password must be pressable again after a failure");

  // And pressing it again succeeds.
  fireEvent.click(retryButton);
  await settle();
  await settle();
  const after = screen.getByLabelText("Paste this into the device") as HTMLInputElement;
  assert.ok(after.value.includes("secondpw"));
  assert.equal(screen.queryByText("The relay could not be reached."), null, "the error must clear on a later success");
});

test("flipping the segmented control before Save re-fetches the OTHER protocol's address, without saving", async (t) => {
  const requested: (string | undefined)[] = [];
  const g = serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onPushAddress: (id, protocol) => {
        requested.push(protocol);
        return {
          status: 200,
          body:
            protocol === "whip"
              ? { protocol: "whip", address: `http://192.168.1.50:8788/video/${id}/whip`, password: "video:testpw" }
              : { protocol: "srt", address: `srt://192.168.1.50:8890?streamid=publish:${id}:video:testpw`, password: "testpw" },
        };
      },
    },
  );
  mount();
  await pageReady();
  assert.ok((await eventually(() => screen.getByLabelText("Paste this into the device")) as HTMLInputElement).value.startsWith("srt://"));

  fireEvent.click(screen.getByRole("button", { name: "WHIP (OBS)" }));
  await settle();
  await settle();

  // The field is already there, holding the SRT address; it changes once the
  // other protocol's preview has been fetched.
  await eventually(() => {
    const address = screen.getByLabelText("Paste this into the device") as HTMLInputElement;
    assert.ok(address.value.startsWith("http://"), address.value);
  });
  assert.ok(requested.includes("whip"), "expected a GET carrying ?protocol=whip");

  // Nothing was saved: no PATCH/POST /api/video/feeds went out for this.
  assert.equal(
    g.calls.some((c) => c.method === "PATCH" || (c.method === "POST" && c.url.endsWith("/api/video/feeds"))),
    false,
    "flipping the segmented control alone must never save anything",
  );
});

test("a stale preview response landing late must not clobber a newer one — a request counter drops it", async (t) => {
  let heldRelease: ((r: { status: number; body: unknown }) => void) | null = null;
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onPushAddress: (id, protocol) => {
        if (protocol === "srt" && !heldRelease) {
          // The INITIAL mount load — held until the test releases it, well
          // after the WHIP preview below has already resolved.
          return new Promise((resolve) => {
            heldRelease = resolve;
          });
        }
        return {
          status: 200,
          body: { protocol: protocol ?? "srt", address: `http://192.168.1.50:8788/video/${id}/${protocol}`, password: `${protocol}pw` },
        };
      },
    },
  );
  mount();
  await pageReady();
  // The initial srt load is held — nothing to assert on it yet.

  fireEvent.click(screen.getByRole("button", { name: "WHIP (OBS)" }));
  await settle();
  await settle();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));
  await showPassword();
  let password = screen.getByLabelText("Password") as HTMLInputElement;
  assert.equal(password.value, "whippw");

  heldRelease!({
    status: 200,
    body: { protocol: "srt", address: "srt://192.168.1.50:8890?streamid=publish:feed-push:video:initialpw", password: "initialpw" },
  });
  await settle();
  await settle();

  password = screen.getByLabelText("Password") as HTMLInputElement;
  assert.equal(
    password.value,
    "whippw",
    "a stale (older) response landing late must not overwrite the newer preview — under the bug it does",
  );
});

// A rotation and a preview each report their own failure. A rotation that
// was already in flight, landing successfully after a newer preview failed,
// must not clear the preview's error: nothing about that preview succeeded.
test("a slow rotation that succeeds after a newer preview failed leaves the preview's error on screen", async (t) => {
  let releaseRotation: ((r: { status: number; body: unknown }) => void) | null = null;
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onPushAddress: (id, protocol) =>
        protocol === "whip"
          ? { status: 500, body: { error: "relay read failed" } }
          : {
              status: 200,
              body: { protocol: "srt", address: `srt://192.168.1.50:8890?streamid=publish:${id}:video:testpw`, password: "testpw" },
            },
      onNewPushPassword: () =>
        new Promise((resolve) => {
          releaseRotation = resolve;
        }),
    },
  );
  mount();
  await pageReady();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));
  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "WHIP (OBS)" }));
  await settle();
  await settle();
  assert.equal(!!screen.queryByText("Couldn't read the push address."), true, "expected the failed preview's error");

  releaseRotation!({
    status: 200,
    body: { protocol: "srt", address: "srt://192.168.1.50:8890?streamid=publish:feed-push:video:rotatedpw", password: "rotatedpw", applied: true, kicked: "none" },
  });
  await settle();
  await settle();
  assert.equal(
    !!screen.queryByText("Couldn't read the push address."),
    true,
    "the rotation's success cleared an error about a different request",
  );
});

test("New password during an unsaved preview re-fetches the address for the protocol the control shows, rather than flipping to the saved one", async (t) => {
  let rotated = false;
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onPushAddress: (id, protocol) => ({
        status: 200,
        body: {
          protocol: protocol ?? "srt",
          address: `http://192.168.1.50:8788/video/${id}/${protocol}`,
          password: rotated ? "freshpw" : "oldpw",
        },
      }),
      onNewPushPassword: () => {
        rotated = true;
        return {
          status: 200,
          body: { protocol: "srt", address: "srt://192.168.1.50:8890?streamid=publish:feed-push:video:freshpw", password: "freshpw", applied: true, kicked: "none" },
        };
      },
    },
  );
  mount();
  await pageReady();

  fireEvent.click(screen.getByRole("button", { name: "WHIP (OBS)" }));
  await settle();
  await settle();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));
  await showPassword();
  let password = screen.getByLabelText("Password") as HTMLInputElement;
  assert.equal(password.value, "oldpw", "sanity: the preview shows the OLD password before any rotation");

  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  await settle();
  await settle();

  const address = screen.getByLabelText("Paste this into the device") as HTMLInputElement;
  password = screen.getByLabelText("Password") as HTMLInputElement;
  assert.ok(address.value.startsWith("http://"), `expected the control's OWN protocol (WHIP), not the saved SRT one: ${address.value}`);
  assert.equal(password.value, "freshpw", "expected the re-preview to carry the freshly rotated password");
  assert.equal(
    screen.getByRole("button", { name: "WHIP (OBS)" }).getAttribute("aria-pressed"),
    "true",
    "the segmented control itself must still show WHIP",
  );
});

test("switching protocol while a rotation is in flight still shows the rotation's own note once it resolves", async (t) => {
  let releaseRotation: ((r: { status: number; body: unknown }) => void) | null = null;
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS, relay: RUNNING_RELAY },
    {
      onNewPushPassword: () =>
        new Promise((resolve) => {
          releaseRotation = resolve;
        }),
      onPushAddress: (id, protocol) => ({
        status: 200,
        body: { protocol: protocol ?? "srt", address: `http://192.168.1.50:8788/video/${id}/${protocol}`, password: `${protocol}pw` },
      }),
    },
  );
  mount();
  await pageReady();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));

  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  await settle();

  // Flip the segmented control WHILE the rotation is still held — this
  // bumps the request counter (via load()'s own re-fetch), which must
  // supersede the DATA the rotation carries but never the rotation's own
  // note about what happened to the previous publisher.
  fireEvent.click(screen.getByRole("button", { name: "WHIP (OBS)" }));
  await settle();
  await settle();

  releaseRotation!({
    status: 200,
    body: {
      protocol: "srt",
      address: "srt://192.168.1.50:8890?streamid=publish:feed-push:video:freshpw",
      password: "freshpw",
      applied: false,
      kicked: "none",
    },
  });
  await settle();
  await settle();

  assert.ok(
    screen.getByText("The relay did not take the new password yet; it will on its next start"),
    "expected the rotation's own note to still show, even though the control was flipped mid-flight",
  );
});

test("the Copy button reads \"Copy\" before any click, never stale \"Copied\" from an earlier render", async (t) => {
  // This proves only the button's OWN starting label — the secure-clipboard
  // flip itself needs navigator.clipboard/isSecureContext stubbed, which the
  // dedicated test below does; jsdom's own default (both undefined) is
  // exactly Stage Utility's own plain-HTTP LAN deployment, so this test's
  // scope is real, not a stand-in for the flip.
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  mount();
  await pageReady();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));
  assert.ok(screen.getByRole("button", { name: "Copy" }), "expected the button to read \"Copy\" before any click");
});

test("the secure-clipboard Copy path flips the button to \"Copied\" and reverts after COPIED_LABEL_MS — stubbing navigator.clipboard and isSecureContext, which jsdom does not provide on its own", async (t) => {
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  try {
    mount();
    await pageReady();
    await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await settle();
    await settle();
    assert.ok(screen.getByRole("button", { name: "Copied" }), "expected the label to flip once the secure copy resolves");

    await act(async () => {
      await new Promise((r) => setTimeout(r, COPIED_LABEL_MS + 50));
    });
    assert.ok(screen.getByRole("button", { name: "Copy" }), "expected the label to revert after COPIED_LABEL_MS");
  } finally {
    delete (window as { isSecureContext?: unknown }).isSecureContext;
    delete (navigator as { clipboard?: unknown }).clipboard;
  }
});

test("a second Copy restarts the \"Copied\" label's timer instead of letting the first one cut it short", async (t) => {
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
  try {
    mount();
    await pageReady();
    await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await settle();
    await wait(COPIED_LABEL_MS / 2);
    fireEvent.click(screen.getByRole("button", { name: "Copied" }));
    await settle();
    // Past the first click's deadline, inside the second's.
    await wait(COPIED_LABEL_MS / 2 + 200);
    assert.ok(screen.getByRole("button", { name: "Copied" }), "the first click's timer reverted a label the second click had just set");
    await wait(COPIED_LABEL_MS);
    assert.ok(screen.getByRole("button", { name: "Copy" }), "expected the label to revert after the second click's own delay");
  } finally {
    delete (window as { isSecureContext?: unknown }).isSecureContext;
    delete (navigator as { clipboard?: unknown }).clipboard;
  }
});

test("leaving the editor cancels the \"Copied\" label's timer", async (t) => {
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  // This component's own timer is the only one set with exactly this delay.
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    const handle = realSet(fn, ms, ...rest);
    if (ms === COPIED_LABEL_MS) live.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle);
    realClear(handle);
  }) as typeof clearTimeout;
  try {
    const view = mount();
    await pageReady();
    await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await settle();
    await settle();
    assert.equal(live.size, 1, "the copy should have a label timer running");
    view.unmount();
    assert.equal(live.size, 0, "the label timer was left running after the editor went away");
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
    delete (window as { isSecureContext?: unknown }).isSecureContext;
    delete (navigator as { clipboard?: unknown }).clipboard;
  }
});

test("blurring the address field clears the fallback's \"Press Ctrl+C / Cmd+C\" hint", async (t) => {
  serve(t, { ...makeState([pushFeed()]), kinds: ALL_KINDS });
  mount();
  await pageReady();
  const addressInput = (await eventually(() => screen.getByLabelText("Paste this into the device"))) as HTMLInputElement;
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await settle();
  assert.ok(screen.getByText("Press Ctrl+C / Cmd+C to copy"), "expected the fallback hint to show first");

  fireEvent.blur(addressInput);
  await settle();
  // A boolean, never the raw element: on failure `assert.equal` renders a
  // diff of both operands, and a live DOM node's circular parent/owner
  // references make that diff pathologically slow (tens of seconds, not a
  // bug in the app — a footgun in the assertion itself, discovered by this
  // test's own red proof, and worth calling out rather than only working
  // around it here).
  assert.equal(
    !!screen.queryByText("Press Ctrl+C / Cmd+C to copy"),
    false,
    "expected blurring the address field to clear the fallback hint",
  );
});

const RUNNING_RELAY = {
  state: "running" as const,
  version: "1.21.1",
  ports: DEFAULT_VIDEO_PORTS,
};

/** Mounts, rotates once, and returns whether the "could not be dropped" /
 *  "did not take the new password" notes are on screen — shared by the
 *  four rotation-note scenarios below, which differ only in `relay` and the
 *  rotation response's own `applied`/`kicked`. */
async function rotateAndCheckNotes(t: TestContext, relay: VideoState["relay"], applied: boolean, kicked: "dropped" | "none" | "failed") {
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS, relay },
    {
      onNewPushPassword: () => ({
        status: 200,
        body: { protocol: "srt", address: "srt://192.168.1.50:8890?streamid=publish:feed-push:video:p2", password: "p2", applied, kicked },
      }),
    },
  );
  mount();
  await pageReady();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value, "the address never loaded"));
  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  await settle();
  return {
    appliedNote: !!screen.queryByText("The relay did not take the new password yet; it will on its next start"),
    kickedNote: !!screen.queryByText("The device already sending could not be dropped; it keeps sending until it reconnects"),
  };
}

test("applied:false shows its own note while the relay is running", async (t) => {
  const notes = await rotateAndCheckNotes(t, RUNNING_RELAY, false, "none");
  assert.equal(notes.appliedNote, true);
  assert.equal(notes.kickedNote, false);
});

test("kicked:\"failed\" shows its own note while the relay is running — a publisher really was connected and dropping it did not work", async (t) => {
  const notes = await rotateAndCheckNotes(t, RUNNING_RELAY, true, "failed");
  assert.equal(notes.kickedNote, true);
  assert.equal(notes.appliedNote, false);
});

test("kicked:\"none\" shows NO note while the relay is running — nobody was publishing is not a failure worth flagging", async (t) => {
  const notes = await rotateAndCheckNotes(t, RUNNING_RELAY, true, "none");
  assert.equal(notes.kickedNote, false, "\"none\" must never be read as \"could not be dropped\"");
  assert.equal(notes.appliedNote, false);
});

test("kicked:\"dropped\" shows no note either — a successful kick is not a failure", async (t) => {
  const notes = await rotateAndCheckNotes(t, RUNNING_RELAY, true, "dropped");
  assert.equal(notes.kickedNote, false);
  assert.equal(notes.appliedNote, false);
});

test("with no relay running, neither note fires even for applied:false and kicked:\"failed\"", async (t) => {
  const notes = await rotateAndCheckNotes(t, { state: "off" }, false, "failed");
  assert.equal(notes.appliedNote, false, "no relay running — the note must not fire even though applied is false");
  assert.equal(notes.kickedNote, false, "no relay running — the note must not fire even though kicked is \"failed\"");
});

// ── The draft row, and empty fields with placeholders ───────────────────────
//
// What is NOT unit-tested: that the draft row is highlighted like a selected
// row. jsdom loads no stylesheet, so a class check would only compare strings;
// it was driven in a browser instead.

const draftRow = () => screen.queryByTestId("draft-feed-row");

test("a new feed's fields start empty with placeholders; an existing feed shows its values", async (t) => {
  serve(t, { ...makeState([pullFeed()]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();
  let name = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  let address = container.querySelector('input[aria-label="Address"]') as HTMLInputElement;
  assert.equal(name.value, "Program (IMAG)", "an existing feed shows its real name");
  assert.equal(address.value, "rtsp://192.0.2.21:8554/stream2", "an existing feed shows its real address");

  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();
  name = container.querySelector('input[aria-label="Name"]') as HTMLInputElement;
  address = container.querySelector('input[aria-label="Address"]') as HTMLInputElement;
  assert.equal(name.value, "");
  assert.equal(name.placeholder, "New feed");
  assert.equal(address.value, "");
  assert.equal(address.placeholder, "rtsp://");
});

test("Add feed shows a draft row that follows the typed name and address, and Cancel removes it", async (t) => {
  serve(t, { ...makeState([pullFeed()]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();
  assert.equal(draftRow() === null, true, "no draft row before Add feed");

  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();
  let row = draftRow();
  assert.ok(row, "expected a draft row right after Add feed");
  assert.equal(row!.getAttribute("aria-current"), "true");
  assert.ok(row!.textContent!.includes("New feed"), "an empty name reads New feed");
  assert.ok(row!.textContent!.includes("Not saved"));
  assert.ok(row!.textContent!.includes("Not set up yet"));

  fireEvent.change(container.querySelector('input[aria-label="Name"]') as HTMLInputElement, { target: { value: "Lobby cam" } });
  fireEvent.change(container.querySelector('input[aria-label="Address"]') as HTMLInputElement, { target: { value: "rtsp://192.0.2.7/x" } });
  row = draftRow();
  assert.ok(row!.textContent!.includes("Lobby cam"), "the row follows the Name box");
  assert.ok(row!.textContent!.includes("rtsp://192.0.2.7/x"), "the row shows the address");
  assert.equal(row!.textContent!.includes("Not set up yet"), false);

  fireEvent.click(row!);
  assert.ok(draftRow(), "clicking the draft row keeps it");

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await settle();
  assert.equal(draftRow() === null, true, "Cancel removes the draft row");
});

test("selecting another feed removes the draft row", async (t) => {
  serve(t, { ...makeState([pullFeed(), embedFeed({ id: "feed-2", name: "Lobby relay" })]), kinds: ALL_KINDS });
  mount();
  await pageReady();
  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();
  assert.ok(draftRow());
  fireEvent.click(screen.getByText("Lobby relay"));
  await settle();
  assert.equal(draftRow() === null, true, "selecting a feed drops the draft row");
});

test("Save with an empty name shows the error and sends nothing", async (t) => {
  const g = serve(t, { ...makeState([pullFeed()]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();
  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();
  fireEvent.change(container.querySelector('input[aria-label="Address"]') as HTMLInputElement, { target: { value: "rtsp://192.0.2.7/x" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  assert.ok(screen.getByText("Give the feed a name"));
  assert.equal(g.calls.some((c) => c.method === "POST" && c.url.endsWith("/api/video/feeds")), false, "no request for an unnamed feed");
});

test("Save with an empty or scheme-only address shows an error and sends nothing", async (t) => {
  const g = serve(t, { ...makeState([pullFeed()]), kinds: ALL_KINDS });
  const { container } = mount();
  await pageReady();
  fireEvent.click(screen.getByRole("button", { name: "Add feed" }));
  await settle();
  fireEvent.change(container.querySelector('input[aria-label="Name"]') as HTMLInputElement, { target: { value: "Lobby cam" } });
  for (const url of ["", "rtsp://", "  rtsp://  "]) {
    fireEvent.change(container.querySelector('input[aria-label="Address"]') as HTMLInputElement, { target: { value: url } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();
    assert.ok(screen.getByText(/^Enter the address/), `expected the address error for ${JSON.stringify(url)}`);
  }
  assert.equal(g.calls.some((c) => c.method === "POST" && c.url.endsWith("/api/video/feeds")), false, "no request for an address-less feed");
});

// ── Camera checks (video:probe) ─────────────────────────────────────────────
//
// What the page shows from the server's checks of pulled cameras: the Ready,
// Not answering, Standby (SRT) and Checking pills with the approved status
// design's wording, and the relay's own Live winning over any of them.
//
// NOT covered here, and why: the Checking dot's pulse and its being held still
// under prefers-reduced-motion are CSS (renderer/styles.css,
// .video-probe-checking-dot), and jsdom loads no stylesheet. Driven in a real
// browser instead, in light and dark. This file proves the class is on the dot.

const { probeView, checkedAgeMs } = await import("./feed-list.js");

const NOW = 1_800_000_000_000;

function rowOf(name: string): HTMLElement {
  const row = screen.getAllByText(name).map((el) => el.closest("button")).find((b): b is HTMLButtonElement => b !== null);
  assert.ok(row, `no list row for ${name}`);
  return row;
}

test("probeView: the Ready line says what answered and how long ago, and drops what it does not know", () => {
  const feed = pullFeed();
  const view = (entry: import("@main/types/video").VideoProbeEntry, ageMs: number) => probeView(feed, entry, ageMs);
  assert.deepEqual(view({ state: "ready", codec: "H264", width: 1920, height: 1080, checkedAt: 0 }, 4000)?.line, {
    text: "Camera answers · H.264 1920 × 1080 · checked 4 s ago",
    bad: false,
  });
  assert.equal(view({ state: "ready", codec: "H265", checkedAt: 0 }, 4000)?.line?.text, "Camera answers · H.265 · checked 4 s ago", "no size known");
  assert.equal(view({ state: "ready", width: 1280, height: 720, checkedAt: 0 }, 0)?.line?.text, "Camera answers · 1280 × 720 · checked 0 s ago", "no codec known");
  assert.equal(view({ state: "ready", checkedAt: 0 }, 125_000)?.line?.text, "Camera answers · checked 2 min ago", "nothing about the picture");
  assert.equal(view({ state: "ready", codec: "MJPEG", checkedAt: 0 }, 0)?.line?.text, "Camera answers · MJPEG · checked 0 s ago", "an unfamiliar codec is shown as the camera spells it");
  assert.deepEqual(view({ state: "ready", checkedAt: 0 }, 0)?.pill, { label: "Ready", tint: "bg-fill text-fg-muted", dot: "bg-live-9" });
});

test("checkedAgeMs counts the server's own age of the answer plus how long this page has held it, whatever either clock says", () => {
  const entry = { state: "ready" as const, checkedAt: 5_000_000 };
  // The server's clock is years away from anything the browser would say; only differences are used.
  assert.equal(checkedAgeMs({ feeds: {}, at: 5_004_000 }, entry, 1000, 1000), 4000, "just received");
  assert.equal(checkedAgeMs({ feeds: {}, at: 5_004_000 }, entry, 1000, 8000), 11_000, "held for 7 s since");
  assert.equal(checkedAgeMs({ feeds: {}, at: 5_004_000 }, entry, Number.POSITIVE_INFINITY, 8000), 4000, "not stamped yet counts as just received");
  assert.equal(checkedAgeMs({ feeds: {}, at: 4_000_000 }, entry, 0, 0), 0, "an answer from the server's future is never negative");
});

test("probeView: the other four states, and when it stands aside", () => {
  const feed = pullFeed();
  assert.equal(probeView(feed, undefined, 0), null, "no entry: the row is as it was");
  assert.deepEqual(probeView(feed, { state: "unchecked", checkedAt: 0 }, 0)?.line, {
    text: "SRT can't be checked without streaming it · shows Live once something plays it",
    bad: false,
  });
  assert.equal(probeView(feed, { state: "unchecked", checkedAt: 0 }, 0)?.pill.label, "Standby");
  assert.equal(probeView(feed, { state: "checking", checkedAt: 0 }, 0)?.pill.label, "Checking");
  assert.equal(probeView(feed, { state: "checking", checkedAt: 0 }, 0)?.line?.text, "Checking…");
  assert.match(probeView(feed, { state: "checking", checkedAt: 0 }, 0)!.pill.dot, /video-probe-checking-dot/);
  const busy = probeView(feed, { state: "checking", checkedAt: 0, busy: true }, 0)!;
  assert.equal(busy.pill.label, "Checking", "the pill stays Checking");
  assert.deepEqual(busy.line, { text: "The camera is busy answering another request · trying again", bad: false });
  const failed = probeView(feed, { state: "failed", reason: "The camera refused the login · check the username and password", checkedAt: 0 }, 0)!;
  assert.equal(failed.pill.label, "Not answering");
  assert.equal(failed.line?.bad, true);
  assert.equal(failed.line?.text, "The camera refused the login · check the username and password");
  const since = probeView(feed, { state: "failed", reason: "x", checkedAt: 0, since: NOW - 60_000 }, 0)!;
  assert.match(since.line!.text, /^x · since \d/);

  for (const state of ["live", "delayed"] as const) {
    const live = pullFeed({ status: state === "live" ? { state: "live" } : { state: "delayed", delayedBecause: "b-frames" } });
    assert.equal(probeView(live, { state: "failed", reason: "x", checkedAt: 0 }, 0), null, `${state} wins over a probe result`);
  }
  for (const other of [pushFeed(), externalFeed(), embedFeed()]) {
    assert.equal(probeView(other, { state: "failed", reason: "x", checkedAt: 0 }, 0), null, `a ${other.kind} feed is never described by a camera check`);
  }
});

test("each probe state renders its pill and sub-line on the page, from what the server pushes", async (t) => {
  const feeds = [
    pullFeed({ id: "ready-cam", name: "Ready cam", status: { state: "standby" } }),
    pullFeed({ id: "bad-cam", name: "Bad cam", status: { state: "standby" } }),
    pullFeed({ id: "srt-cam", name: "SRT cam", status: { state: "standby" }, sourceLine: "Pulled from a device · srt://192.0.2.9:9000", source: { kind: "pull", url: "srt://192.0.2.9:9000", username: "" } }),
    pullFeed({ id: "wait-cam", name: "Wait cam", status: { state: "standby" } }),
    pullFeed({ id: "none-cam", name: "None cam", status: { state: "standby" } }),
  ];
  serve(
    t,
    { ...makeState(feeds), kinds: ALL_KINDS },
    {
      probe: {
        at: Date.now(),
        feeds: {
          "ready-cam": { state: "ready", codec: "H264", width: 1280, height: 720, checkedAt: Date.now() - 4000 },
          "bad-cam": { state: "failed", reason: "No answer from 192.0.2.5 for this path · check the address and path", checkedAt: Date.now(), since: Date.now() - 60_000 },
          "srt-cam": { state: "unchecked", checkedAt: Date.now() },
          "wait-cam": { state: "checking", checkedAt: Date.now() },
        },
      },
    },
  );
  mount();
  await pageReady();

  const ready = within(rowOf("Ready cam"));
  assert.ok(ready.getByText("Ready"));
  assert.match(ready.getByText(/^Camera answers/).textContent!, /^Camera answers · H\.264 1280 × 720 · checked \d+ s ago$/);

  const bad = within(rowOf("Bad cam"));
  assert.ok(bad.getByText("Not answering"));
  const reason = bad.getByText(/^No answer from 192\.0\.2\.5 for this path · check the address and path · since /);
  assert.match(reason.className, /text-danger-11/, "the reason reads in the danger tone");

  const srt = within(rowOf("SRT cam"));
  assert.ok(srt.getByText("Standby"));
  assert.ok(srt.getByText("SRT can't be checked without streaming it · shows Live once something plays it"));

  const waiting = within(rowOf("Wait cam"));
  assert.ok(waiting.getByText("Checking"));
  assert.ok(waiting.getByText("Checking…"));
  assert.match(waiting.getByText("Checking").querySelector("span")!.className, /video-probe-checking-dot/);

  const none = within(rowOf("None cam"));
  assert.ok(none.getByText("Standby"), "no probe data: Standby, as before");
  assert.equal(none.queryByText(/Camera answers|Checking|Not answering/), null);
});

test("the relay's own Live wins over a probe result, and a push feed is untouched by one", async (t) => {
  serve(
    t,
    { ...makeState([pullFeed({ id: "live-cam", name: "Live cam", status: { state: "live", width: 1920, height: 1080 } }), pushFeed({ id: "push-cam", name: "Push cam" })]), kinds: ALL_KINDS },
    { probe: { at: Date.now(), feeds: { "live-cam": { state: "failed", reason: "stale news", checkedAt: Date.now() }, "push-cam": { state: "failed", reason: "should not show", checkedAt: Date.now() } } } },
  );
  mount();
  await pageReady();
  const live = within(rowOf("Live cam"));
  assert.ok(live.getByText("Live"));
  assert.ok(live.getByText("WebRTC · under 1 s behind"), "its own sub-line, unchanged");
  assert.equal(live.queryByText("Not answering"), null);
  assert.equal(screen.queryByText("stale news"), null);

  const push = within(rowOf("Push cam"));
  assert.ok(push.getByText("Waiting for source"), "a push feed keeps its relay status");
  assert.equal(screen.queryByText("should not show"), null);
});

const WITH_720P = { play: { via: "relay", whep: "/video/feed-pull_720p/whep", hls: "/video/feed-pull_720p/index.m3u8" }, status: { state: "standby" } } as const;
const pullWith720p = (over: Partial<VideoFeedView> = {}) =>
  pullFeed({
    source: { kind: "pull", url: "rtsp://192.0.2.21:554/PGM", username: "", substreamUrl: "rtsp://192.0.2.21:554/PGM2" },
    status: { state: "standby" },
    substream: WITH_720P,
    ...over,
  });

test("a feed with a 720p address: the row counts the screens on each stream, and one shown only at 720p is Live", async (t) => {
  const on = (outputId: string, stream: "full" | "720p") => ({ outputId, feedId: "feed-pull", via: "webrtc" as const, stream, struggling: false, lagging: false, jitterBufferMsInWindow: null, droppedInWindow: 0, decodedInWindow: 100, stallsInWindow: 0, width: 1280, height: 720, reportedAt: Date.now(), episode: null, laggingEpisode: null });
  const feed = pullWith720p({ substream: { ...WITH_720P, status: { state: "live", width: 1280, height: 720 } } });
  serve(t, { ...makeState([feed], [on("display-1", "720p"), on("display-2", "720p"), on("display-3", "full")]), kinds: ALL_KINDS });
  mount();
  await pageReady();
  const row = within(rowOf("Program (IMAG)"));
  for (const says of ["Live", "WebRTC · under 1 s behind", "1280 × 720", "2 screens at 720p", "1 screen at full size"]) assert.ok(row.getByText(says));
  assert.ok(row.queryByText(/^On /) === null, "the row still counts screens without saying which stream");
  // Its own address not answering is still what the row has to say.
  assert.equal(probeView(feed, { state: "failed", reason: "x", checkedAt: 0 }, 0)?.pill.label, "Not answering");
  assert.equal(probeView(feed, { state: "ready", checkedAt: 0 }, 0), null);
});

test("the 720p address: shown, checked while it is the saved one, saved, and left out of the save once cleared", async (t) => {
  const probe = (entry: object) => ({ at: 1_004_000, feeds: { "feed-pull": { state: "ready" as const, checkedAt: 1_000_000 }, "feed-pull_720p": { checkedAt: 1_000_000, ...entry } as import("@main/types/video").VideoProbeEntry } });
  const g = serve(
    t,
    { ...makeState([pullWith720p()]), kinds: ALL_KINDS },
    { probe: probe({ state: "ready", codec: "H264", width: 1280, height: 720 }), onUpdateFeed: (id, body) => ({ status: 200, body: echoUpdate(id, body) }) },
  );
  const { container } = mount();
  await pageReady();
  const field = container.querySelector('input[aria-label="720p address"]') as HTMLInputElement;
  assert.equal(field.value, "rtsp://192.0.2.21:554/PGM2");
  assert.match(screen.getByRole("status").textContent!, /^Answers · H\.264 1280 × 720 · checked \d s ago$/);

  act(() => FakeEventSource.last!.push("video:probe", probe({ state: "failed", reason: "x" })));
  assert.equal(screen.getByRole("status").textContent, "Not answering. Screens play the full feed.");

  fireEvent.change(field, { target: { value: "rtsp://192.0.2.21:554/PGM3 " } });
  assert.ok(screen.queryByRole("status") === null, "nothing has asked the address being typed");
  const sent = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await settle();
    await settle();
    return (g.calls.filter((c) => c.method === "PATCH").at(-1)!.body as { source: unknown }).source;
  };
  assert.deepEqual(await sent(), { kind: "pull", url: "rtsp://192.0.2.21:554/PGM", username: "", substreamUrl: "rtsp://192.0.2.21:554/PGM3" });
  fireEvent.change(field, { target: { value: "" } });
  assert.deepEqual(await sent(), { kind: "pull", url: "rtsp://192.0.2.21:554/PGM", username: "" });
});

test("'checked N s ago' follows the server's own ages, not the browser's clock: a display hours out still reads 4 s", async (t) => {
  // The server's snapshot is stamped a day and a bit away from this machine's clock.
  const serverAt = Date.now() + 26 * 3600 * 1000;
  serve(
    t,
    { ...makeState([pullFeed({ id: "skew-cam", name: "Skew cam", status: { state: "standby" } })]), kinds: ALL_KINDS },
    { probe: { at: serverAt, feeds: { "skew-cam": { state: "ready", codec: "H264", checkedAt: serverAt - 4000 } } } },
  );
  mount();
  await pageReady();
  assert.match(within(rowOf("Skew cam")).getByText(/^Camera answers/).textContent!, /checked [4-5] s ago$/, "the browser's clock leaked into the age");
});

test("a busy camera that has never answered says so on a Checking row", async (t) => {
  serve(
    t,
    { ...makeState([pullFeed({ id: "busy-cam", name: "Busy cam", status: { state: "standby" } })]), kinds: ALL_KINDS },
    { probe: { at: Date.now(), feeds: { "busy-cam": { state: "checking", busy: true, checkedAt: Date.now() } } } },
  );
  mount();
  await pageReady();
  const row = within(rowOf("Busy cam"));
  assert.ok(row.getByText("Checking"));
  assert.ok(row.getByText("The camera is busy answering another request · trying again"));
});

test("audioStatusText ends the unavailable sentence with one full stop, whether or not the reason had one", async () => {
  const { audioStatusText } = await import("./feed-editor");
  assert.equal(audioStatusText({ state: "unavailable", reason: "ffmpeg is not installed on this server" }), "Audio unavailable: ffmpeg is not installed on this server.");
  assert.equal(audioStatusText({ state: "unavailable", reason: "the path is not valid." }), "Audio unavailable: the path is not valid.");
});

test("a failed video:state read says so instead of spinning forever", async (t) => {
  serve(t, makeState([pushFeed()]), { stateFails: true });
  mount();
  await settle();
  await settle();
  const note = await eventually(() => screen.getByRole("alert"));
  assert.match(note.textContent ?? "", /Couldn't load the video feeds\./);
  assert.equal(screen.queryByRole("heading", { name: "Video feeds" }), null, "no page behind the error");
});

// Rotation against a competing preview read. The password on screen must be the
// rotation's, never an older read's. These drive the REAL race: a preview begun
// while the rotation is out reads the server before the new password exists.
test("a preview read begun during a rotation cannot leave the revoked password on screen", async (t) => {
  let rotated = false;
  let releaseRotation: ((r: FeedResponse) => void) | null = null;
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onPushAddress: (id, protocol) => ({
        status: 200,
        body: { protocol: protocol ?? "srt", address: `http://192.168.1.50:8788/video/${id}/${protocol}`, password: rotated ? "freshpw" : "oldpw" },
      }),
      onNewPushPassword: () =>
        new Promise((resolve) => {
          releaseRotation = (r) => {
            rotated = true;
            resolve(r);
          };
        }),
    },
  );
  mount();
  await pageReady();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value));

  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  // Preview WHIP while the rotation is out: answered with the OLD password.
  fireEvent.click(screen.getByRole("button", { name: "WHIP (OBS)" }));
  await settle();
  await settle();
  await showPassword();
  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "oldpw", "sanity: the preview read the pre-rotation password");

  releaseRotation!({
    status: 200,
    body: { protocol: "srt", address: "srt://192.168.1.50:8890?streamid=publish:feed-push:video:freshpw", password: "freshpw", applied: true, kicked: "none" },
  });
  await settle();
  await settle();
  await eventually(() => assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "freshpw", "the revoked password is still on screen"));
});

test("a preview read that straddles a rotation is dropped when it answers late, not painted over the new password", async (t) => {
  let rotated = false;
  let holdReads = false;
  let releaseRotation: ((r: FeedResponse) => void) | null = null;
  const heldPreviews: ((r: FeedResponse) => void)[] = [];
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onPushAddress: (id, protocol) =>
        holdReads
          ? new Promise((resolve) => heldPreviews.push(resolve))
          : { status: 200, body: { protocol: protocol ?? "srt", address: `srt://h/${id}`, password: rotated ? "freshpw" : "oldpw" } },
      onNewPushPassword: () =>
        new Promise((resolve) => {
          releaseRotation = resolve;
        }),
    },
  );
  mount();
  await pageReady();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value));
  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  // Flip away and back while the rotation is out: the newest preview read is
  // for the protocol the rotation answers for, begun mid-rotation and held.
  holdReads = true;
  fireEvent.click(screen.getByRole("button", { name: "WHIP (OBS)" }));
  await settle();
  fireEvent.click(screen.getByRole("button", { name: "SRT" }));
  await settle();
  assert.equal(heldPreviews.length, 2, "sanity: both preview reads are held");
  // The rotation lands with the fresh password for the protocol on screen.
  rotated = true;
  holdReads = false;
  releaseRotation!({ status: 200, body: { protocol: "srt", address: "srt://h/feed-push", password: "freshpw", applied: true, kicked: "none" } });
  await settle();
  await settle();
  // The held read finally answers, with the pre-rotation password.
  heldPreviews[1]!({ status: 200, body: { protocol: "srt", address: "srt://h/feed-push", password: "oldpw" } });
  await settle();
  await settle();
  await showPassword();
  assert.equal((screen.getByLabelText("Password") as HTMLInputElement).value, "freshpw", "a read older than the rotation overwrote it");
});

test("a failed rotation says so and re-reads what the relay holds", async (t) => {
  let reads = 0;
  serve(
    t,
    { ...makeState([pushFeed()]), kinds: ALL_KINDS },
    {
      onPushAddress: (id, protocol) => {
        reads++;
        return { status: 200, body: { protocol: protocol ?? "srt", address: `srt://h/${id}`, password: "testpw" } };
      },
      onNewPushPassword: () => ({ status: 500, body: { error: "The relay could not be reached." } }),
    },
  );
  mount();
  await pageReady();
  await eventually(() => assert.ok((screen.getByLabelText("Paste this into the device") as HTMLInputElement).value));
  const before = reads;
  fireEvent.click(screen.getByRole("button", { name: "New password" }));
  await settle();
  await settle();
  assert.ok(screen.getByText("The relay could not be reached."), "the failure must be shown");
  assert.ok(reads > before, "a failed rotation must re-read the stored address, since it may have moved");
});

test("Save sends the address, username and embed reference without surrounding spaces", async (t) => {
  const g = serve(t, makeState([embedFeed({ id: "emb", name: "Emb" }), externalFeed({ id: "ext", name: "Ext" }), pullFeed({ id: "pl", name: "Pull" })]), {
    onUpdateFeed: (id) => ({ status: 200, body: { feed: id === "ext" ? externalFeed({ id: "ext", name: "Ext" }) : id === "emb" ? embedFeed({ id: "emb", name: "Emb" }) : pullFeed({ id: "pl", name: "Pull" }) } }),
  });
  mount();
  await pageReady();
  // Embed feed (selected first): the reference.
  fireEvent.change(await eventually(() => screen.getByLabelText("Channel")), { target: { value: " UC1234567890123456789012 " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();
  // External feed: the address.
  fireEvent.click(screen.getByText("Ext"));
  await settle();
  fireEvent.change(await eventually(() => screen.getByLabelText("WebRTC (WHEP) or HLS address")), { target: { value: "  https://relay.example.org/a.whep  " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();
  // Pull feed: the address and username.
  fireEvent.click(screen.getByText("Pull"));
  await settle();
  fireEvent.change(await eventually(() => screen.getByLabelText("Address")), { target: { value: " rtsp://192.0.2.21:8554/s " } });
  fireEvent.change(screen.getByLabelText("Username"), { target: { value: " admin " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();

  const patches = g.calls.filter((c) => c.method === "PATCH").map((c) => (c.body as { patch?: unknown }).patch ?? c.body) as { source: Record<string, string> }[];
  assert.equal(patches.length, 3, "expected one PATCH per Save");
  assert.equal(patches[0]!.source.ref, "UC1234567890123456789012");
  assert.equal(patches[1]!.source.url, "https://relay.example.org/a.whep");
  assert.equal(patches[2]!.source.url, "rtsp://192.0.2.21:8554/s");
  assert.equal(patches[2]!.source.username, "admin");
});

test("a pull feed stored with no username opens, and its save sends an empty one", async (t) => {
  // A hand-edited file can hold one; the server serves it with "" (VideoSource),
  // and the page must not throw on one that reaches it without.
  const noUser = pullFeed({ source: { kind: "pull", url: "rtsp://192.0.2.21:8554/stream2" } as never });
  const g = serve(t, makeState([noUser]));
  const { container } = mount();
  await pageReady();
  fireEvent.change(container.querySelector('input[aria-label="Name"]') as HTMLInputElement, { target: { value: "Renamed" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  await settle();
  const patch = g.calls.find((c) => c.method === "PATCH" && c.url.includes("/api/video/feeds/feed-pull"));
  assert.ok(patch, "expected a video:updateFeed request");
  assert.equal((patch!.body as { source: { username: string } }).source.username, "");
});

const RESI: ResiFeedsDTO = {
  account: "connected",
  encoders: [
    { id: "enc-slate", site: "Larkspur Hall", state: "live", event: null, stream: "one", format: { video: { codec: "HEVC", width: 1920, height: 1080, fps: 59.94, kbps: 6000 }, audio: { codec: "AAC", sampleRate: 48000, channels: 8, kbps: 1024 } } },
    { id: "enc-basalt", site: "", state: "off-air", event: null, stream: null, format: null },
  ],
  decoders: [{ id: "ven-juniper", site: "Juniper Room", state: "live", event: "Morning service", stream: "one", format: null }],
};
const resiFeed = (over: Partial<VideoFeedView> = {}): VideoFeedView => ({
  id: "hall", name: "Hall feed", kind: "resi", sourceLine: "Resi stream · Encoder", source: { kind: "resi", device: "encoder", id: "enc-slate" }, play: { via: "resi", device: "encoder", id: "enc-slate" }, status: { state: null }, ...over,
});
const withResi = (feeds: VideoFeedView[] = []): VideoState => ({ ...makeState(feeds), kinds: ["external", "resi"] });
const sourceSelect = () => screen.getByLabelText("Source") as HTMLSelectElement;
const sources = () => [...sourceSelect().options].map((o) => o.textContent);
const nameField = () => screen.getByLabelText("Name") as HTMLInputElement;

test("a Resi stream is added by choosing any device on the account, which fills in the name until one is typed", async (t) => {
  let sent: unknown;
  serve(t, withResi(), { resi: RESI, onAddFeed: (body) => ((sent = body), { status: 200, body: { feed: resiFeed() } }) });
  mount();
  await pageReady();
  await eventually(() => assert.deepEqual(sources(), ["Another WebRTC or HLS address", "Resi stream"]));
  fireEvent.change(sourceSelect(), { target: { value: "resi" } });
  await settle();
  const rows = await eventually(() => {
    const labels = screen.getAllByRole("radio").map((r) => r.closest("label")!);
    assert.equal(labels.length, 3);
    return labels;
  });
  assert.deepEqual(rows.map((r) => [...r.querySelectorAll("span > span.block")].map((s) => s.textContent)), [
    ["Slate Encoder", "Larkspur Hall · Encoder", "1080p59.94 HEVC, 8 ch"],
    ["Encoder 2", "Encoder", "Off air"],
    ["Juniper Room", "Juniper Room · Decoder · Current event: Morning service", "Live"],
  ]);

  fireEvent.change(nameField(), { target: { value: "Hall" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  assert.deepEqual([sent, screen.queryByText("Choose a Resi stream") !== null], [undefined, true], "saved with no stream");
  fireEvent.change(nameField(), { target: { value: "" } });
  const pick = async (i: number) => (fireEvent.click(screen.getAllByRole("radio")[i]!), settle());
  await pick(0);
  assert.equal(nameField().value, "Slate Encoder");
  assert.match(screen.getByTestId("draft-feed-row").textContent ?? "", /Resi stream · Encoder/);
  await pick(1);
  assert.equal(nameField().value, "Encoder 2");
  fireEvent.change(nameField(), { target: { value: "Hall feed" } });
  await pick(0);
  assert.equal(nameField().value, "Hall feed", "a typed name was replaced");
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await settle();
  assert.deepEqual(sent, { name: "Hall feed", source: { kind: "resi", device: "encoder", id: "enc-slate" } });
});

test("Resi stream is offered only while Resi is connected, and the editor says when it is out of reach", async (t) => {
  for (const [resi, note] of [[undefined, false], [{ account: "unreachable", encoders: null, decoders: null }, true]] as const) await t.test(resi?.account ?? "off", async (t) => {
    const g = serve(t, withResi(), { resi });
    mount();
    await pageReady();
    await settle();
    assert.equal(screen.queryByText("Resi unreachable") !== null, note);
    assert.deepEqual(sources(), ["Another WebRTC or HLS address"]);
    assert.equal(g.calls.some((c) => c.path === "/api/resi/feeds"), note, "Resi was asked about while it is off");
    cleanup();
    __resetReplayCacheForTests();
  });
});

test("a Resi feed's row says what its device is doing, and one Resi has dropped says so in the editor", async (t) => {
  const row = (id: string, shows: string, gone: boolean) => t.test(id, async (t) => {
    const feed = resiFeed({ source: { kind: "resi", device: "encoder", id }, play: { via: "resi", device: "encoder", id } });
    serve(t, withResi([feed]), { resi: RESI });
    mount();
    await pageReady();
    await settle();
    const text = screen.getByRole("button", { current: true }).textContent ?? "";
    const dropped = await eventually(() => {
      assert.ok(screen.queryAllByRole("radio").length === 3);
      return screen.queryByText("Resi no longer lists the encoder this feed was set to.") !== null;
    });
    assert.deepEqual([text, dropped], [shows, gone]);
    cleanup();
    __resetReplayCacheForTests();
  });
  await row("enc-slate", "Hall feedLiveResi stream · EncoderLarkspur HallHLS, direct from Resi", false);
  await row("enc-basalt", "Hall feedOff airResi stream · EncoderHLS, direct from Resi", false);
  await row("enc-gone", "Hall feedResi stream · EncoderHLS, direct from Resi", true);
});

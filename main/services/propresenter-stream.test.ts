// The held ProPresenter status stream: its framing, its fallback, and its
// liveness.
//
// Every case runs against a REAL http.createServer on an ephemeral port that
// speaks ProPresenter's own wire format — chunked, CRLF-framed, `event:` names
// exactly as 21.3 sends them, and the 1Hz `timer/system_time` heartbeat. The
// service dials it with `http.request`, so what the stub receives is what a booth
// machine would have received. Nothing here knows the address of a real one, and
// nothing in this file streams from one.
//
// The event names in WIRE below are transcribed from a capture of the real
// subscription on ProPresenter 21.3, and they are the point of half this file.
// They are NOT the names that were subscribed:
//
//   subscribed                  arrives as
//   status/slide                /v1/status/slide
//   timers/current              /v1/timers/current
//   playlist/active             /v1/playlist/active
//   timer/system_time           /v1/timer/system_time
//   presentation/slide_index    v1/presentation/slide_index   (no leading slash)
//   presentation/active         v1/presentation/current       (renamed, too)
//
// Three ways to get the dispatch wrong, and each loses a different half of the
// dashboard. The document fixture is a faithful copy of the real shape (15
// groups, 7 arrangements, `current_arrangement` as a bare uuid, `arrangements[]
// .groups` as a list of group uuids) with synthetic names, because the shape is
// what buildStatus reads and the church's song list is not this repo's business.
//
// Timing: frames are fed for real and read back through getStatus(), so every
// wait is a poll-until-true with a bound rather than a fixed sleep.

import assert from "node:assert/strict";
import { afterEach, after, before, describe, it } from "node:test";
import * as http from "node:http";

import {
  IDLE_INTERVAL_MS,
  POLL_INTERVAL_MS,
  propresenterService,
  propresenterManager,
} from "./propresenter-service.js";
import { addBroadcastListener, setSubscriberCheck } from "./broadcaster.js";
import { serviceWindow, DEFAULT_RECONNECT_SCHEDULE } from "./service-window.js";
import { SSE_MAX_BUFFER } from "./sse-reader.js";
import type { ProPresenterStatusDTO } from "../types/stage.js";
import { sleep, until } from "./fixtures/within.js";

// THE unattended appliance. Without this the broadcaster fails open — its
// documented behaviour before a transport registers a check — and the fallback
// poll's demand gate reads "somebody is watching" for the whole file, which is
// the one state that gate cannot be wrong in.
setSubscriberCheck(() => false);

/** Stands in for an in-process consumer of `propresenter:status`. There is no
 *  real one today; the fallback poll's gate has to be right before there is. */
let ppWanted = false;
propresenterService.addDemandSource(() => ppWanted);

// ── The wire ─────────────────────────────────────────────────────────────────

/** Event names exactly as ProPresenter 21.3 sends them. See the header. */
const WIRE = {
  slide: "/v1/status/slide",
  slideIndex: "v1/presentation/slide_index",
  active: "v1/presentation/current",
  playlist: "/v1/playlist/active",
  timers: "/v1/timers/current",
  heartbeat: "/v1/timer/system_time",
} as const;

/** One SSE block, CRLF-framed the way the capture was. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
}

const PRESENTATION_UUID = "11111111-1111-4111-8111-111111111111";
const ARRANGEMENT_UUID = "22222222-2222-4222-8222-222222222222";
const PLAYLIST_UUID = "33333333-3333-4333-8333-333333333333";

const BLACK = { red: 0, green: 0, blue: 0, alpha: 1 };
const RED = { red: 1, green: 0, blue: 0, alpha: 1 };

/** Groups in document order, with a slide count each, as the real doc has. */
const GROUPS = [
  { name: "Intro", uuid: "g-intro", color: BLACK, texts: [""] },
  { name: "Verse 1", uuid: "g-v1", color: RED, texts: ["line one", "line two"] },
  { name: "Chorus 1", uuid: "g-c1", color: RED, texts: ["chorus one", "chorus two"] },
];

/** The `presentation/active` document, in ProPresenter's own shape. */
function presentationDoc(padTo = 0): unknown {
  const groups = GROUPS.map((g) => ({
    name: g.name,
    color: g.color,
    uuid: g.uuid,
    slides: g.texts.map((text) => ({ enabled: true, notes: "", text, label: "", size: 0 })),
  }));
  const doc = {
    presentation: {
      id: { uuid: PRESENTATION_UUID, name: "Opening Song", index: 4 },
      groups,
      has_timeline: false,
      presentation_path: "",
      destination: "presentation",
      arrangements: [
        { id: { uuid: ARRANGEMENT_UUID, name: "Full Song", index: 0 }, groups: GROUPS.map((g) => g.uuid) },
      ],
      current_arrangement: ARRANGEMENT_UUID,
      type: "presentation",
      is_authorized: true,
      // Only used by the buffer-cap case: a field long enough to push one frame
      // past a cap, standing in for a sermon deck's worth of notes.
      ...(padTo ? { presentation_path: "x".repeat(padTo) } : {}),
    },
  };
  return doc;
}

/** Total slides across the arrangement — what slideCount has to come out as. */
const TOTAL_SLIDES = GROUPS.reduce((n, g) => n + g.texts.length, 0);

const SLIDE_FRAME = {
  current: { text: "line one", notes: "", uuid: "s-1" },
  next: { text: "line two", notes: "", uuid: "s-2" },
};
const SLIDE_INDEX_FRAME = {
  presentation_index: {
    index: 1,
    presentation_id: { uuid: PRESENTATION_UUID, name: "Opening Song", index: 4 },
  },
};
/** The NEXT slide, one group on: index 3 is "Chorus 1"'s first slide. Together
 *  with ADVANCED_INDEX this is one advance, which ProPresenter sends as two
 *  frames — and publishing between them is a frame nobody should ever see. */
const ADVANCED_SLIDE = {
  current: { text: "chorus one", notes: "", uuid: "s-4" },
  next: { text: "chorus two", notes: "", uuid: "s-5" },
};
const ADVANCED_INDEX = {
  presentation_index: {
    index: 3,
    presentation_id: { uuid: PRESENTATION_UUID, name: "Opening Song", index: 4 },
  },
};
const PLAYLIST_FRAME = {
  presentation: {
    playlist: { uuid: PLAYLIST_UUID, name: "Sunday", index: 3 },
    item: { uuid: "i-1", name: "Opening Song", index: 1 },
  },
  announcements: { playlist: null, item: null, playlist_item: null },
};
const TIMERS_FRAME = [
  { id: { uuid: "t-1", name: "Countdown", index: 0 }, time: "00:05:00", state: "running" },
  { id: { uuid: "t-2", name: "Reflection", index: 1 }, time: "00:03:00", state: "stopped" },
];
const PLAYLIST_ITEMS = {
  items: [
    { id: { uuid: "i-1", name: "Opening Song", index: 1 } },
    { id: { uuid: "i-2", name: "Message", index: 2 } },
  ],
};

// ── The stub ─────────────────────────────────────────────────────────────────

let server: http.Server;
let port = 0;

/** Every request the stub saw, as "METHOD path". */
let seen: string[] = [];
/** What the stub answers the subscription with. 200 holds a stream. */
let subscribeStatus = 200;
/** What `/v1/playlist/<uuid>` answers — 404 is what a PCO-linked playlist does. */
let playlistStatus = 200;
/** Held subscription responses, so a case can push frames or hang up. */
let streams: http.ServerResponse[] = [];
/** Heartbeat ticker, armed per held stream. */
let heartbeats: ReturnType<typeof setInterval>[] = [];
/** Send the heartbeat on a new stream? Off is a stream that has gone dead. */
let heartbeatOn = true;
/** Send the six-frame snapshot burst on subscribe, as the real one does? */
let burstOn = true;
/** Accept the subscribe connection and then never answer it at all. */
let stallSubscribe = false;
/** Accept the subscribe connection and then kill the socket, unanswered. */
let resetSubscribe = false;
/** Sockets held open by a stalled subscribe, closed in the reset. */
let stalled: http.ServerResponse[] = [];
/** The body of the last subscription request, so a case can read the endpoints. */
let lastSubscribeBody = "";
/** Refuse the next N `/version` probes with a 500 — a booth Mac that blips, not
 *  one that is gone. Counts down, so the machine comes back by itself. */
let versionFailures = 0;
/** Hold every /version response until releaseVersion(), parking a connect on it. */
let holdVersion = false;
/** The /version responses currently parked. */
let heldVersion: http.ServerResponse[] = [];
/** Delay on `/v1/playlist/<uuid>`, so a case can hold a real request in flight. */
let playlistDelayMs = 0;
/** Hold every `/v1/playlist/<uuid>` answer until releasePlaylist(), so a case
 *  decides exactly when the read lands rather than racing a delay. */
let holdPlaylist = false;
/** The playlist answers currently parked. */
let heldPlaylist: (() => void)[] = [];
/** When each `/v1/playlist/<uuid>` read reached the stub — the back-off's own
 *  deadlines, measured rather than written by the test. */
let playlistReadAt: number[] = [];

/** Answer every parked /version, letting the connects behind them resume. */
function releaseVersion(): void {
  const parked = heldVersion;
  heldVersion = [];
  for (const res of parked) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ host_description: "ProPresenter 21.3", api_version: "v1" }));
  }
}

/** Answer every parked playlist read. */
function releasePlaylist(): void {
  const parked = heldPlaylist;
  heldPlaylist = [];
  for (const answer of parked) answer();
}

/** Push a chunk to every held stream. */
function push(chunk: string): void {
  for (const res of streams) res.write(chunk);
}

/** The snapshot burst ProPresenter sends the moment a subscription opens. */
function snapshotBurst(doc: unknown = presentationDoc()): string {
  return (
    frame(WIRE.slideIndex, SLIDE_INDEX_FRAME) +
    frame(WIRE.slide, SLIDE_FRAME) +
    frame(WIRE.timers, TIMERS_FRAME) +
    frame(WIRE.playlist, PLAYLIST_FRAME) +
    frame(WIRE.heartbeat, 1789176690) +
    frame(WIRE.active, doc)
  );
}

before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    seen.push(`${req.method} ${url}`);

    if (url === "/version") {
      // Parked, not answered: this is the await a connect() sits on while a
      // reconfigure restarts the instance underneath it.
      if (holdVersion) {
        heldVersion.push(res);
        return;
      }
      if (versionFailures > 0) {
        versionFailures--;
        res.writeHead(500);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ host_description: "ProPresenter 21.3", api_version: "v1" }));
      return;
    }

    if (req.method === "POST" && url.startsWith("/v1/status/updates")) {
      lastSubscribeBody = "";
      req.setEncoding("utf8");
      req.on("data", (c: string) => (lastSubscribeBody += c));
      if (stallSubscribe) {
        // Connected, and then nothing: no status line, no headers, no body.
        stalled.push(res);
        return;
      }
      if (resetSubscribe) {
        // Connected, then the socket dies before any response — a machine that
        // answered /version and went away between the two requests.
        res.destroy();
        return;
      }
      if (subscribeStatus < 200 || subscribeStatus >= 300) {
        res.writeHead(subscribeStatus);
        res.end();
        return;
      }
      // 21.3 answers with `transfer-encoding: chunked` and NO content-type.
      res.writeHead(200, { Connection: "close" });
      // FLUSHED, not left for the first write. Node holds headers until a body
      // chunk, so a case that accepts the subscription and then sends nothing at
      // all — a wedged update publisher — would otherwise be indistinguishable
      // from `stallSubscribe`, and would trip the client's header deadline
      // instead of its silence watchdog.
      res.flushHeaders();
      streams.push(res);
      res.on("close", () => {
        streams = streams.filter((s) => s !== res);
      });
      if (burstOn) res.write(snapshotBurst());
      if (heartbeatOn) {
        // The real heartbeat: once a second, whatever else is happening. Sped up
        // so a watchdog case does not spend fifteen seconds waiting for silence.
        const tick = setInterval(() => res.write(frame(WIRE.heartbeat, Date.now() / 1000 | 0)), 25);
        heartbeats.push(tick);
        res.on("close", () => clearInterval(tick));
      }
      return;
    }

    if (url.startsWith("/v1/playlist/") && url !== "/v1/playlist/active") {
      playlistReadAt.push(Date.now());
      const answer = (): void => {
        if (playlistStatus !== 200) {
          res.writeHead(playlistStatus);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(PLAYLIST_ITEMS));
      };
      if (holdPlaylist) heldPlaylist.push(answer);
      else if (playlistDelayMs) setTimeout(answer, playlistDelayMs);
      else answer();
      return;
    }

    // The endpoints the FALLBACK poll asks for, one GET each.
    const pollBodies: Record<string, unknown> = {
      "/v1/presentation/active": presentationDoc(),
      "/v1/status/slide": SLIDE_FRAME,
      "/v1/presentation/slide_index": SLIDE_INDEX_FRAME,
      "/v1/playlist/active": PLAYLIST_FRAME,
      "/v1/timers/current": TIMERS_FRAME,
    };
    if (url in pollBodies) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(pollBodies[url]));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});

after(async () => {
  propresenterService.stop();
  propresenterManager.apply(null, []);
  for (const t of heartbeats) clearInterval(t);
  for (const s of streams) s.destroy();
  console.log = realLog;
  console.warn = realWarn;
  await new Promise<void>((r) => server.close(() => r()));
});

// ── Log capture ──────────────────────────────────────────────────────────────
//
// Three of the log lines below are the deliverable, not decoration: an operator
// debugging a blank stage display on a Sunday reads exactly these. Captured for
// the whole file rather than per case, both to assert on them and to keep a
// reconnect case from writing forty lines into the run.

const realLog = console.log;
const realWarn = console.warn;
let logged: string[] = [];
console.log = (...a: unknown[]) => logged.push(a.map(String).join(" "));
console.warn = (...a: unknown[]) => logged.push(a.map(String).join(" "));

const loggedMatching = (re: RegExp): string[] => logged.filter((l) => re.test(l));

// ── Broadcast capture ────────────────────────────────────────────────────────
//
// Every frame that actually went out on "propresenter:status", in order. The bus
// has no listener removal, so this is registered once for the file and cleared
// per case, exactly as the log capture is. The coalescing window is what needs
// it: collapsing two frames into one changes nothing about the state the panel
// ends up in, and is visible only in how many frames reached the channel.

let published: ProPresenterStatusDTO[] = [];
addBroadcastListener((channel, payload) => {
  if (channel === "propresenter:status") published.push(payload as ProPresenterStatusDTO);
});

// ── Connection-report capture ────────────────────────────────────────────────
//
// What the INTEGRATIONS CARD is told, which is a different thing from the DTO
// and is the half that shipped broken. `integration-manager.applyPropresenter`
// attaches exactly this listener and writes every report straight into the row,
// so the array below is the row's history.
//
// The wedged-publisher guard was written against `status().connected` alone and
// passed while the row it exists to turn red read green: the payload goes
// offline (that half worked) and the row went connected → error → connected and
// stayed there. Nothing that asserts on the DTO can see it.

interface ConnReport {
  state: string;
  message: string | null;
}
let reports: ConnReport[] = [];
propresenterService.setConnectionListener((state, message) => reports.push({ state, message }));

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Comfortably past PUBLISH_COALESCE_MS plus a round trip to the stub. */
const PUBLISH_SETTLE_MS = 60;

interface Reachable {
  streamIdleMs: number;
  streamFallback: boolean;
  playlistRetryAt: number;
  playlistRetryBaseMs: number;
  playlistRetryMaxMs: number;
  pollMs: number;
  req: unknown;
  scheduleIn(ms: number): void;
  connect(): Promise<void>;
  running: boolean;
  publishAgain: boolean;
}
/** The private fields a case needs to reach. Reaching in beats exporting a
 *  test-only setter: every one of these is an implementation detail. */
const inner = (svc: unknown): Reachable => svc as Reachable;

/**
 * Run `fn` with the window-aware retry clamp switched off.
 *
 * `serviceWindow.capDelayMs` FLOORS every retry at one second while a schedule
 * is enabled, and one is by default with no windows known. A case that shortens
 * `reconnectBaseMs` to 30ms to watch the ramp therefore watches 1s, 1s, 1s …
 * and cannot tell a forgiven back-off from a ramped one until attempt 5. Off,
 * the delay is the raw `base * 2 ** attempt` the service computed, which is the
 * number these cases are about.
 *
 * Restored on the way out: the schedule is a process-wide singleton and the
 * cases either side of this one read it.
 */
async function withoutRetryClamp(fn: () => Promise<void>): Promise<void> {
  serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE, enabled: false });
  try {
    await fn();
  } finally {
    serviceWindow.setSchedule({ ...DEFAULT_RECONNECT_SCHEDULE });
  }
}

const status = (): ProPresenterStatusDTO => propresenterService.getStatus();
/** What the extras half of the Integrations card reads for one instance. */
const instConn = (id: string) => propresenterManager.getInstancesDto().conn[id];
const subscribes = (): string[] => seen.filter((s) => s.startsWith("POST /v1/status/updates"));
const polls = (): string[] =>
  seen.filter((s) => s.startsWith("GET /v1/") && !s.startsWith("GET /v1/playlist/3"));

/** Configure the primary at the stub and wait until its stream is up. `pollMs`
 *  is the FALLBACK cadence and changes nothing on the stream path — it is there
 *  so a case can pin it low enough that a poll wrongly re-armed beside the
 *  stream fires inside the case's own wait. */
async function streaming(pollMs?: number): Promise<void> {
  point("127.0.0.1", port, pollMs);
  await until(() => streams.length > 0, "the subscription to reach the stub");
}

/** Reset everything a case can have changed. */
afterEach(() => {
  propresenterService.stop();
  propresenterManager.apply(null, []);
  for (const t of heartbeats) clearInterval(t);
  heartbeats = [];
  for (const s of streams) s.destroy();
  streams = [];
  seen = [];
  logged = [];
  published = [];
  reports = [];
  playlistReadAt = [];
  subscribeStatus = 200;
  playlistStatus = 200;
  playlistDelayMs = 0;
  holdPlaylist = false;
  releasePlaylist();
  heartbeatOn = true;
  burstOn = true;
  stallSubscribe = false;
  resetSubscribe = false;
  versionFailures = 0;
  holdVersion = false;
  for (const r of heldVersion) r.destroy();
  heldVersion = [];
  for (const s of stalled) s.destroy();
  stalled = [];
  point("", 0);
  propresenterService.stop();
});

// ── The framing ──────────────────────────────────────────────────────────────


/** setTarget + start, which is what the old configure() did in one call. The
 *  service now separates WHERE (setTarget) from WHETHER (start/stop), because
 *  the two disable paths call stop() without ever revisiting the target — see
 *  ProPresenterService.setTarget. */
function point(host: string, port: number, pollMs?: number): void {
  propresenterService.setTarget(host, port, pollMs);
  if (host && port > 0) propresenterService.start();
  else propresenterService.stop();
}

describe("the event name ProPresenter actually sends", () => {
  it("fills the whole DTO from one snapshot burst", async () => {
    await streaming();
    await until(() => status().currentSlideText === "line one", "the burst to publish");

    const s = status();
    // Every field, because each one comes from a different frame and a dispatch
    // that matched the SUBSCRIBED names ("status/slide", "presentation/active")
    // rather than the version-prefixed ones on the wire matches none of them and
    // leaves all of this null.
    assert.equal(s.connected, true);
    assert.equal(s.currentSlideText, "line one");
    assert.equal(s.nextSlideText, "line two");
    assert.equal(s.slideIndex, 2, "presentation/slide_index did not land");
    assert.equal(s.slideCount, TOTAL_SLIDES, "the presentation document did not land");
    assert.deepEqual(s.currentSection, { name: "Verse 1", colorHex: "#ff0000" });
    assert.equal(s.currentServiceItem, "Opening Song", "playlist/active did not land");
    assert.deepEqual(
      s.timers.map((t) => t.name),
      ["Countdown"],
      "timers/current did not land (only the running one is published)",
    );
  });

  it("accepts the two presentation frames that carry NO leading slash", async () => {
    // Four of the six frames are "/v1/x" and these two are "v1/x". A dispatch
    // that normalised by stripping a required "/v1/" loses exactly the frames
    // that drive sections, slide count and progress — and the other four still
    // land, so the panel looks alive while half of it is blank.
    heartbeatOn = false;
    burstOn = false;
    await streaming();
    push(frame(WIRE.slide, SLIDE_FRAME));
    push(frame("v1/presentation/slide_index", SLIDE_INDEX_FRAME));
    push(frame("v1/presentation/current", presentationDoc()));
    await until(() => status().slideCount != null, "the un-slashed frames to publish");

    const s = status();
    assert.equal(s.slideIndex, 2);
    assert.equal(s.slideCount, TOTAL_SLIDES);
    assert.equal(s.slidesRemaining, TOTAL_SLIDES - 2);
    assert.deepEqual(s.currentSection, { name: "Verse 1", colorHex: "#ff0000" });
  });

  it("reads the document from presentation/CURRENT, which is not what was subscribed", async () => {
    // The subscription asks for "presentation/active". The frame comes back named
    // "presentation/current" — a different endpoint name for the same 14KB
    // document. Keying the dispatch on the subscribed name is the natural way to
    // write this and it never matches.
    heartbeatOn = false;
    burstOn = false;
    await streaming();
    assert.match(
      seen.find((s) => s.startsWith("POST")) ?? "",
      /status\/updates\?sse/,
      "the subscription is not the ?sse form, so the event names would be un-prefixed",
    );
    push(frame(WIRE.slide, SLIDE_FRAME));
    push(frame("v1/presentation/current", presentationDoc()));
    await until(() => status().currentItem != null, "the document to publish");
    assert.equal(status().currentItem, "Opening Song");
    assert.equal(status().slideCount, TOTAL_SLIDES);
  });

  it("subscribes to all six endpoints, heartbeat included, and says so", async () => {
    await streaming();
    await until(() => lastSubscribeBody !== "", "the subscription body to arrive");
    // timer/system_time is the heartbeat the watchdog counts. Dropping it from
    // the list is silent — the panel still works — right up to the Sunday a dead
    // stream is never noticed.
    assert.deepEqual(JSON.parse(lastSubscribeBody), [
      "status/slide",
      "presentation/slide_index",
      "presentation/active",
      "playlist/active",
      "timers/current",
      "timer/system_time",
    ]);
    // Waited for, not asserted outright. `lastSubscribeBody` is set by the STUB
    // SERVER when the request arrives; this line is written by the CLIENT in its
    // response callback. Those are two different events, and asserting on the
    // second after waiting for the first is a race that widens under load -- it
    // read `0 !== 1` on a CI runner. Wait for at least one, then assert exactly
    // one, so "said once" is still guarded.
    await until(
      () => loggedMatching(/streaming 6 endpoints from 127\.0\.0\.1:/).length > 0,
      "the streaming line to be logged",
    );
    assert.deepEqual(loggedMatching(/streaming 6 endpoints from 127\.0\.0\.1:/).length, 1);
  });

  // NOT GUARDED, deliberately: handleStreamEvent returns early on
  // `timer/system_time` so a heartbeat does not rebuild the DTO once a second.
  // A guard for it was written, and it stayed GREEN with the early return
  // deleted and `case "timer/system_time": break;` added to the switch — the
  // natural wrong way to write it. Nothing observable changes, because emit()
  // already drops an unchanged frame: the rev does not advance, no broadcast goes
  // out, and no request is made. The only cost is CPU — playOrderSections over
  // the whole document, once a second, per instance — which no assertion here can
  // see. Rather than ship a thirteenth vacuous guard, the guard was deleted and
  // this note left in its place.
});

// ── The point of the change ──────────────────────────────────────────────────

describe("a held stream costs no requests", () => {
  it("makes three requests to connect — probe, subscribe, playlist — and none after", async () => {
    // The poll interval is pinned to its 200ms floor, and the wait below is past
    // two of them. That is load-bearing: at the 1000ms default this case cannot
    // fail on the regression it exists for. Re-arming the poll beside the stream
    // — `scheduleIn(this.pollMs)` after a "streaming" outcome, the natural way
    // this comes back — left it green, because the poll it armed was slower than
    // the case's own wait.
    await streaming(200);
    await until(() => status().currentSlideText === "line one", "the burst to publish");
    // /version, the subscribe, and one playlist read for the items list.
    const atRest = [...seen];
    assert.deepEqual(
      atRest,
      ["GET /version", "POST /v1/status/updates?sse", `GET /v1/playlist/${PLAYLIST_UUID}`],
      "connecting cost more than the probe, the subscribe and one playlist read",
    );

    // Twenty slide advances — the busiest thing a service does.
    for (let i = 0; i < 20; i++) {
      push(frame(WIRE.slide, { current: { text: `line ${i}`, notes: "" }, next: null }));
    }
    await until(() => status().currentSlideText === "line 19", "the last slide to publish");
    await sleep(500); // two of the configured 200ms intervals, and then some

    assert.deepEqual(
      seen,
      atRest,
      `the stream made ${seen.length - atRest.length} further requests — the poll it replaced ` +
        "made six a cycle, and the whole point of holding a stream is that the steady state is zero",
    );
  });

  it("holds the stream open with nobody watching at all", async () => {
    // This REVERSES the poll's demand gate on purpose. With no browser and no
    // in-process consumer, the old code dropped to a five-second keepalive poll;
    // an idle stream is cheaper than that, so it simply stays up.
    await streaming();
    await until(() => status().currentSlideText === "line one", "the burst to publish");
    assert.equal(streams.length, 1);

    push(frame(WIRE.slide, { current: { text: "unwatched", notes: "" }, next: null }));
    await until(
      () => status().currentSlideText === "unwatched",
      "an unwatched instance to keep publishing",
    );
    assert.equal(streams.length, 1, "the stream was dropped when nobody was watching");
  });
});

// ── The fallback ─────────────────────────────────────────────────────────────

describe("a ProPresenter that refuses the subscription", () => {
  it("falls back to the poll, and the poll works", async () => {
    subscribeStatus = 404;
    point("127.0.0.1", port);
    await until(() => status().currentSlideText === "line one", "the poll to publish");

    // The fallback is a real path, not a comment: the five GETs went out and the
    // DTO they build is the same one the stream builds.
    assert.deepEqual(polls().sort(), [
      "GET /v1/playlist/active",
      "GET /v1/presentation/active",
      "GET /v1/presentation/slide_index",
      "GET /v1/status/slide",
      "GET /v1/timers/current",
    ]);
    const s = status();
    assert.equal(s.slideCount, TOTAL_SLIDES);
    assert.deepEqual(s.currentSection, { name: "Verse 1", colorHex: "#ff0000" });
    assert.equal(s.currentServiceItem, "Opening Song");
  });

  it("says which status refused it, once", async () => {
    subscribeStatus = 501;
    point("127.0.0.1", port);
    await until(() => status().currentSlideText === "line one", "the poll to publish");
    assert.deepEqual(loggedMatching(/status\/updates unsupported/), [
      "[propresenter] status/updates unsupported (HTTP 501) — falling back to polling " +
        "for the rest of this run",
    ]);
  });

  it("stops re-asking: one refused subscribe, then polls only", async () => {
    subscribeStatus = 404;
    point("127.0.0.1", port);
    await until(() => status().currentSlideText === "line one", "the poll to publish");
    seen = [];
    // Drive two more cycles by hand rather than waiting out the poll interval.
    await inner(propresenterService).connect();
    await inner(propresenterService).connect();
    assert.deepEqual(
      subscribes(),
      [],
      "every poll cycle re-asked for a subscription the machine has already refused",
    );
  });

  it("a transport failure on the subscribe is an outage, NOT an unsupported endpoint", async () => {
    // The distinction matters: pinning the fallback on a machine that merely went
    // away would leave it polling for the rest of the run once it came back. The
    // stub answers /version and then kills the subscribe socket unanswered, which
    // is what a machine rebooting between the two requests does.
    resetSubscribe = true;
    Object.defineProperty(propresenterService, "reconnectBaseMs", {
      get: () => 30,
      configurable: true,
    });
    try {
      point("127.0.0.1", port);
      await until(() => subscribes().length >= 2, "the killed subscribe to be retried");

      assert.equal(
        inner(propresenterService).streamFallback,
        false,
        "a machine that went away was written off as too old to stream — it will poll " +
          "for the rest of the run even once it is back",
      );
      const unsupported = loggedMatching(/unsupported/);
      assert.equal(
        unsupported.length,
        0,
        `an outage was logged as an unsupported endpoint: ${JSON.stringify(unsupported)}`,
      );
      // And it really is retried as a subscribe, not silently downgraded.
      assert.deepEqual(polls(), [], "it fell back to polling instead of re-dialling the stream");
    } finally {
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("a subscribe that fails leaves no dead request handle behind", async () => {
    // The unsupported branch forgets `req` with a comment explaining why. The
    // failed branch did not, and it is the same situation: the caller is about
    // to back off and re-dial, and endStream's ONLY guard is that `stream` and
    // `req` are both null — a late event on a handle left in place tears down
    // and schedules a second reconnect racing the one connect() just armed.
    //
    // The late event itself cannot be staged against a stub, so what is asserted
    // is the invariant it depends on: a subscribe that produced no stream leaves
    // no handle behind. One connect() is driven by hand rather than through the
    // retry loop, because the retry installs a fresh handle within 30ms.
    resetSubscribe = true;
    point("127.0.0.1", port);
    propresenterService.stop(); // no automatic retry racing the assertion
    const svc = inner(propresenterService);
    svc.running = true;
    await svc.connect();
    const leftBehind = svc.req;
    propresenterService.stop();

    assert.equal(
      leftBehind,
      null,
      "the failed subscribe left its dead request handle in place, so a late " +
        "event on it reaches endStream and schedules a reconnect on top of the " +
        "one the failure already scheduled",
    );
  });

  it("the fallback poll still backs off when nobody is watching", async () => {
    // The demand gate the stream drops still belongs on this path: it really does
    // make five requests a cycle. This is the case demand-gating.test.ts points at
    // now that ProPresenter is out of its table.
    subscribeStatus = 404;
    point("127.0.0.1", port);
    await until(() => status().currentSlideText === "line one", "the poll to publish");

    const svc = inner(propresenterService);
    /** One real poll, reporting the delay it chose next. The timer is never armed
     *  (a live poll against the stub would run for the rest of the file) but the
     *  expression that CHOOSES the delay — the gate — runs for real.
     *
     *  DELETED afterwards, not reassigned: `svc.scheduleIn = original` puts a
     *  bound own property over the prototype method and leaves it there, so a
     *  later case runs against a copy bound to whatever `svc` was then. The
     *  reconnectBaseMs override in this file already uses delete. */
    const scheduledDelayMs = async (): Promise<number> => {
      let scheduled: number | null = null;
      svc.scheduleIn = (ms: number) => {
        scheduled = ms;
      };
      try {
        await svc.connect();
      } finally {
        delete (svc as unknown as Record<string, unknown>).scheduleIn;
      }
      if (scheduled === null) {
        assert.fail("the fallback poll scheduled nothing at all — it never reached the gate");
      }
      return scheduled;
    };

    ppWanted = false;
    const idle = await scheduledDelayMs();
    ppWanted = true;
    const active = await scheduledDelayMs();
    ppWanted = false;

    // Both numbers, not "active < idle": that is satisfied by a one-millisecond
    // difference, and both cadences are knowable from the source.
    assert.deepEqual(
      { active, idle },
      { active: POLL_INTERVAL_MS, idle: IDLE_INTERVAL_MS },
      "the fallback poll's cadence is not the configured interval with a consumer " +
        "and the keepalive with none — the gate is gone from the one path that " +
        "still makes five requests a cycle",
    );
  });
});

// ── Liveness ─────────────────────────────────────────────────────────────────

describe("a stream that has died without saying so", () => {
  it("is noticed, and re-dialled", async () => {
    // The failure this exists for: a half-open socket — the booth Mac unplugged,
    // its switch port dropped — emits neither 'end' nor 'error'. Nothing closes,
    // nothing errors, and the stage display shows the slide from before the drop
    // for the rest of the service.
    heartbeatOn = false; // a stream that is up, and silent
    Object.defineProperty(propresenterService, "reconnectBaseMs", {
      get: () => 30,
      configurable: true,
    });
    inner(propresenterService).streamIdleMs = 150;
    try {
      await streaming();
      await until(() => status().currentSlideText === "line one", "the burst to publish");
      assert.equal(subscribes().length, 1);

      await until(
        () => subscribes().length >= 2,
        "the silent stream to be given up on and re-dialled",
      );
      assert.deepEqual(loggedMatching(/stream ended \(no heartbeat for \d+s\) — reconnecting in \d+s/).length, 1);
    } finally {
      inner(propresenterService).streamIdleMs = 15_000;
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("a heartbeat keeps it alive through a silent sermon", async () => {
    // The other half, and why the watchdog may exist at all: subscribing only to
    // slow-changing endpoints and then timing out on silence would reconnect
    // through every quiet stretch. `timer/system_time` is what makes the timer
    // safe, and the stub ticks it the way ProPresenter does.
    inner(propresenterService).streamIdleMs = 150;
    try {
      await streaming();
      await until(() => status().currentSlideText === "line one", "the burst to publish");
      await sleep(500); // >3x the watchdog, with nothing but heartbeats
      assert.equal(
        subscribes().length,
        1,
        "the watchdog fired on a healthy stream — every quiet stretch is a reconnect",
      );
    } finally {
      inner(propresenterService).streamIdleMs = 15_000;
    }
  });

  it("a stream the far end closes is re-dialled, and logged once", async () => {
    Object.defineProperty(propresenterService, "reconnectBaseMs", {
      get: () => 30,
      configurable: true,
    });
    try {
      await streaming();
      await until(() => status().currentSlideText === "line one", "the burst to publish");
      for (const s of streams) s.end();
      await until(() => subscribes().length >= 2, "the closed stream to be re-dialled");
      assert.ok(
        loggedMatching(/stream ended \(.*\) — reconnecting in \d+s/).length >= 1,
        "a stream ended with nothing in the log to read",
      );
    } finally {
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("a listener that throws during a failed connect is logged once, and the retries go on", async () => {
    // GUARD. connect()'s catch drops the panel to OFFLINE, which runs the
    // manager's emit listener. One that throws there escaped through the base
    // class's fire-and-forget connect as an unhandled rejection, which ends the
    // process, and skipped the retry the catch was about to queue.
    const escaped: unknown[] = [];
    const onEscape = (reason: unknown): void => void escaped.push(reason);
    process.on("unhandledRejection", onEscape);
    const svc = propresenterService as unknown as { onEmitCb: (() => void) | null };
    const before = svc.onEmitCb;
    Object.defineProperty(propresenterService, "reconnectBaseMs", { get: () => 30, configurable: true });
    try {
      await withoutRetryClamp(async () => {
        await streaming();
        await until(() => status().connected, "the burst to publish");
        propresenterService.setEmitListener(() => {
          throw new Error("listener boom");
        });
        versionFailures = 1000; // every re-dial's probe fails, so connect()'s catch runs
        const probes = (): number => seen.filter((l) => l === "GET /version").length;
        const probesBefore = probes();
        for (const s of streams) s.end();
        await until(() => probes() >= probesBefore + 3, "the re-dials to keep coming after the throw", 4000);
      });
    } finally {
      svc.onEmitCb = before;
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
      process.off("unhandledRejection", onEscape);
    }

    assert.deepEqual(escaped.map(String), [], "a throw out of connect()'s failure handling escaped as an unhandled rejection");
    assert.deepEqual(
      loggedMatching(/connection attempt failed before it started/),
      ["[propresenter] the connection attempt failed before it started (listener boom) — backing off quietly"],
      "the throw was not said exactly once on the integration's tagged line",
    );
  });

  it("a peer that accepts the connection and never answers does not wedge it", async () => {
    // No response headers, ever — a machine mid-crash, or a proxy that connected
    // upstream and stalled. Without a deadline on the HEADERS the subscribe
    // promise never settles: connect() never returns, nothing is scheduled, and
    // the instance sits there for the rest of the service with nothing in the log.
    //
    // The deadline is on the headers and NOT `timeout:` on the request, because
    // that is a socket-inactivity timer and would kill a healthy stream every
    // time the stage went quiet.
    subscribeStatus = 204; // unused; the handler below never replies at all
    stallSubscribe = true;
    Object.defineProperty(propresenterService, "reconnectBaseMs", {
      get: () => 30,
      configurable: true,
    });
    try {
      point("127.0.0.1", port);
      await until(
        () => subscribes().length >= 2,
        "the stalled subscribe to give up and re-dial",
        12_000,
      );
    } finally {
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("an interval-only save does not re-dial a healthy stream", async () => {
    // GUARD. The apply pass runs on every settings write, and the old configure()
    // was restart() unconditionally — so editing the FALLBACK poll interval, a
    // number the stream path does not even read, tore down a live subscription
    // and opened a new one. It also moved the epoch, which is what made
    // listMacros report a perfectly healthy machine as unreachable.
    await streaming();
    await until(() => status().currentSlideText === "line one", "the burst to publish");
    const before = subscribes().length;

    propresenterService.setTarget("127.0.0.1", port, 900);
    await sleep(200);

    assert.equal(subscribes().length, before, "an interval-only save re-dialled the booth machine");
    assert.equal(streams.length, 1, "the live stream was dropped for a setting the stream does not read");
    assert.equal(inner(propresenterService).pollMs, 900, "the new interval was not applied");
  });

  it("switching the integration off and on reports the stream again", async () => {
    // GUARD. Same defect as the two extras cases below, on the primary, which is
    // the instance with a row on the Integrations card. stop() is exactly what
    // applyPropresenter does when the operator unticks Enabled, and the target
    // does not move across it — so without a reset in stop() the service's
    // second "Streaming from h:p" is dropped as a repeat of the first and the
    // applier's "Connecting to h:p" is the last thing the row was ever told.
    await streaming();
    await until(() => reports.length === 1, "the row to go green");
    const before = reports.length;

    propresenterService.stop();
    await until(() => streams.length === 0, "the stub to see the subscription close");

    point("127.0.0.1", port); // the tick going back on: same host, same port
    await until(() => streams.length === 1, "the stream to come back");
    await sleep(PUBLISH_SETTLE_MS);

    assert.deepEqual(reports.slice(before), [
      { state: "connected", message: `Streaming from 127.0.0.1:${port}` },
    ]);
  });

  it("a ProPresenter that accepts the subscription and says nothing stops reading green", async () => {
    // GUARD. The wedge: the HTTP server is alive, /version answers, the
    // subscription is accepted, and the update publisher emits zero bytes. The
    // loop is report("connected") -> watchdog -> endStream -> reconnect ->
    // /version answers -> repeat, and because endStream deliberately left the
    // badge alone ("the next connect() probes /version, and a machine that is
    // genuinely gone fails THERE"), the card stayed green while every stage
    // display held the slide from before the wedge.
    //
    // FOUR silent streams, and the assertion is on the CONNECTION REPORT.
    // Stopping at the threshold and asserting on the DTO is how the first
    // version of this guard passed while the row it exists to turn red read
    // green: the payload half worked, and the row went
    // connected -> error -> connected and stayed connected for ever, because the
    // error was reported at exactly two and every later stream's 2xx re-reported
    // "connected" over the top of it.
    burstOn = false;
    heartbeatOn = false;
    inner(propresenterService).streamIdleMs = 120;
    Object.defineProperty(propresenterService, "reconnectBaseMs", { get: () => 30, configurable: true });
    try {
      await withoutRetryClamp(async () => {
        await streaming();
        // Two silent streams is the threshold — see SILENT_STREAMS_BEFORE_ERROR —
        // so five subscribes is two past it, with the fourth stream ended.
        await until(() => subscribes().length >= 5, "a fourth silent stream to end", 8000);
        await sleep(100);

        const said = loggedMatching(/accepts the status subscription and then sends nothing/);
        assert.equal(said.length, 1, `expected one line, got ${said.length}:\n${logged.join("\n")}`);
        assert.deepEqual(
          reports,
          [
            { state: "connected", message: `Streaming from 127.0.0.1:${port}` },
            {
              state: "error",
              message:
                `127.0.0.1:${port} accepts the status subscription and then sends nothing — ` +
                "the displays are holding the last slide it sent. Is ProPresenter's Network view wedged?",
            },
          ],
          "the Integrations row does not end red on a publisher that is still wedged",
        );
        assert.equal(
          status().connected,
          false,
          "the payload still says connected, so every display is holding a slide from before the wedge",
        );
      });
    } finally {
      inner(propresenterService).streamIdleMs = 15_000;
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("a wedge the row has drifted off is re-asserted by the next silent stream", async () => {
    // GUARD, and the reason endStream compares `>=` rather than `===`. Strict
    // equality reports the wedge at the instant the count crosses two and never
    // again, so ANYTHING that reports something else afterwards owns the row for
    // the rest of the service. One blip of the booth Mac's HTTP server does it:
    // /version refuses once, the catch in connect() reports "Can't reach", the
    // machine answers again, and the row goes on saying the machine is
    // unreachable while it is answering every request and still wedged.
    burstOn = false;
    heartbeatOn = false;
    inner(propresenterService).streamIdleMs = 120;
    Object.defineProperty(propresenterService, "reconnectBaseMs", { get: () => 30, configurable: true });
    try {
      await withoutRetryClamp(async () => {
        await streaming();
        await until(() => reports.length === 2, "the row to go red on the wedge", 8000);
        // The blip: one refused probe, then the machine is back — and still wedged.
        versionFailures = 1;
        await until(() => reports.length === 3, "the row to be taken over by the unreachable report", 8000);
        await until(() => reports.length === 4, "the next silent stream to end", 8000);

        assert.equal(reports.length, 4, `reports: ${JSON.stringify(reports, null, 2)}`);
        assert.deepEqual(
          reports.map((r) => r.state),
          ["connected", "error", "error", "error"],
        );
        assert.match(reports[1].message ?? "", /accepts the status subscription and then sends nothing/);
        assert.match(reports[2].message ?? "", /Can't reach 127\.0\.0\.1:\d+ — HTTP 500/);
        assert.match(
          reports[3].message ?? "",
          /accepts the status subscription and then sends nothing/,
          "the row still calls a wedged machine unreachable long after it started answering",
        );
      });
    } finally {
      inner(propresenterService).streamIdleMs = 15_000;
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("a wedged publisher that starts sending again turns the row green on the first byte", async () => {
    // The other half of the case above, and the reason the 2xx no longer reports
    // "connected" once the count is past the threshold: something has to, or a
    // machine that recovers leaves the row red for the rest of the service.
    // A BYTE is the proof, because a 2xx is what the wedged machine gives too.
    burstOn = false;
    heartbeatOn = false;
    inner(propresenterService).streamIdleMs = 120;
    Object.defineProperty(propresenterService, "reconnectBaseMs", { get: () => 30, configurable: true });
    try {
      await withoutRetryClamp(async () => {
        await streaming();
        await until(() => reports.some((r) => r.state === "error"), "the row to go red", 8000);
        // The publisher comes back: the next stream carries the heartbeat again.
        heartbeatOn = true;
        await until(() => streams.length > 0, "a stream that is delivering", 8000);
        await until(
          () => reports.at(-1)?.state === "connected",
          "the row to go back to green",
          8000,
        );
        assert.deepEqual(reports.at(-1), {
          state: "connected",
          message: `Streaming from 127.0.0.1:${port}`,
        });
      });
    } finally {
      inner(propresenterService).streamIdleMs = 15_000;
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("a stream that never lasts says so ONCE and lets the back-off ramp", async () => {
    // GUARD. resetBackoff() lived in the 'data' handler, so a peer that sends its
    // six-frame subscribe snapshot and hangs up reset `attempt` to 0 on every
    // cycle: the delay never left the 5s base, and `const first = this.attempt
    // === 0` in endStream was therefore always true — the line that is supposed
    // to be said once was written every five to twenty seconds, indefinitely.
    //
    // The burst is ON here on purpose: data arrives every cycle, which is exactly
    // what defeated the old reset. What forgives the back-off now is a stream
    // LASTING, which this one never does.
    heartbeatOn = false;
    inner(propresenterService).streamIdleMs = 5000; // long, so the watchdog is not what ends these
    Object.defineProperty(propresenterService, "reconnectBaseMs", { get: () => 30, configurable: true });
    try {
      await streaming();
      for (let i = 0; i < 3; i++) {
        await until(() => streams.length > 0, `stream ${i + 1} to be held`, 4000);
        for (const s of streams) s.destroy();
        await until(() => streams.length === 0, `stream ${i + 1} to be seen closed`, 4000);
        await sleep(60);
      }

      assert.equal(
        loggedMatching(/stream ended \(.*\) — reconnecting in/).length,
        1,
        `three dead streams wrote ${loggedMatching(/stream ended/).length} lines:\n${logged.join("\n")}`,
      );
    } finally {
      inner(propresenterService).streamIdleMs = 15_000;
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("a stream that starts holding forgives a ramp it is nowhere near the top of", async () => {
    // GUARD. sustainMs() was `nextDelayMs + streamIdleMs * 2`, so the bar a
    // stream had to clear MOVED WITH THE RAMP and a machine that got better
    // could not catch up with it. At the shipped 5s base and 15s watchdog the
    // windows are 35s, 40s, 50s, 70s, 110s, 150s — a booth machine whose SSE
    // dies every ~25s is past attempt 3 inside two minutes, and from then on a
    // 60-second stream full of heartbeats never resets anything. It re-dials on
    // the 2-minute clamp instead of the 5s base, silently.
    //
    // The arithmetic here: base 40ms, watchdog 60ms. Five quick deaths leave
    // attempt at 5 and nextDelayMs at 640, so stream six needs
    //   capped   min(640, 60) + 120 = 180ms
    //   uncapped        640   + 120 = 760ms
    // It is held for 400ms, which is between the two. Forgiven, the next re-dial
    // is at the 40ms base; unforgiven it is 40 * 2**5 = 1280ms. The assertion is
    // the OBSERVED gap at the stub, not a private counter.
    inner(propresenterService).streamIdleMs = 60;
    Object.defineProperty(propresenterService, "reconnectBaseMs", { get: () => 40, configurable: true });
    try {
      await withoutRetryClamp(async () => {
        await streaming();
        // Phase one: five streams that die the instant they are held. The burst
        // is on, so each one DELIVERS — this is a flaky link, not a wedge, and
        // the silent-stream counter must stay out of it.
        for (let i = 1; i <= 5; i++) {
          await until(() => streams.length > 0, `stream ${i} to be held`, 4000);
          for (const s of streams) s.destroy();
          await until(() => streams.length === 0, `stream ${i} to be seen closed`, 4000);
        }

        // Phase two: the link comes good. Stream six holds, heartbeats and all.
        await until(() => streams.length > 0, "the sixth stream to be held", 4000);
        const before = subscribes().length;
        await sleep(400);
        assert.equal(streams.length, 1, "the held stream was dropped before it could prove anything");

        for (const s of streams) s.destroy();
        await until(
          () => subscribes().length > before,
          "the re-dial after a stream that held to come at the BASE delay",
          600,
        );
      });
    } finally {
      inner(propresenterService).streamIdleMs = 15_000;
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });

  it("stopping a connecting instance does not log an outage", async () => {
    // stop() destroys the in-flight request, which reaches the same catch a dead
    // machine does. A deliberate shutdown writing "unreachable — backing off" is
    // a false alarm in the one place an operator goes looking for real ones.
    point("127.0.0.1", port);
    propresenterService.stop();
    await sleep(200);
    const cried = loggedMatching(/unreachable/);
    assert.equal(
      cried.length,
      0,
      `stopping the integration wrote an outage to the log: ${JSON.stringify(cried)}`,
    );
  });

  it("stopping the service leaves no timer and no socket behind", async () => {
    await streaming();
    await until(() => status().currentSlideText === "line one", "the burst to publish");
    propresenterService.stop();
    await until(() => streams.length === 0, "the stub to see the subscription close");
    seen = [];
    await sleep(150);
    assert.deepEqual(seen, [], "a stopped instance kept dialling");
  });
});

// ── How many publishes, and when ─────────────────────────────────────────────
//
// Three cases about an async gap. None of them changes the state the panel ends
// up in, so none can be seen through getStatus(): they are visible only in how
// many requests went out and how many frames reached the channel.

describe("one run, one publish at a time", () => {
  it("a reconfigure inside the version round trip leaves exactly one stream", async () => {
    // configure() is restart(), which is `stop(); start()` SYNCHRONOUSLY:
    // `running` goes false and back to true inside one tick. A connect() parked
    // on the /version await resumes, sees `running === true`, and subscribes
    // with the host and port it captured before the reconfigure. subscribe()
    // overwrites `stream` and `req`, and whichever assignment loses is never
    // destroyed — closeStream() only knows the last pair. The booth machine is
    // then holding a second server-sent-event stream for the life of the
    // process, its data handler still feeding the same frame buffer.
    //
    // The manager runs the apply pass on EVERY settings write, so the window is
    // one round trip wide. It used to include a bare poll-interval edit; that no
    // longer re-dials at all (see "an interval-only save" below), so the repoint
    // here is a real one — cleared and pointed back at the same stub, which is
    // exactly the stop-then-start the manager does when the host changes.
    holdVersion = true;
    point("127.0.0.1", port);
    await until(() => heldVersion.length === 1, "the first connect to park on /version");
    propresenterService.setTarget(null, null); // the repoint, landing inside the round trip
    point("127.0.0.1", port);
    await until(() => heldVersion.length === 2, "the second connect to park on /version");

    holdVersion = false;
    releaseVersion(); // both parked connects resume

    await until(() => streams.length > 0, "a stream to be held");
    await sleep(200); // room for the abandoned run to open a second one
    // The burst's publish reads the playlist; let it land so no read is still in
    // flight when the case ends and bleeds into the next one's request count.
    await until(() => status().nextServiceItem === "Message", "the burst's publish to land");

    assert.equal(
      subscribes().length,
      1,
      "two subscriptions went out for one instance — the run the reconfigure " +
        "abandoned resumed anyway and opened a stream nothing will ever close",
    );
    assert.equal(streams.length, 1, "the stub is holding a second, orphaned stream");
  });

  it("holds one publish at a time across a real playlist request", async () => {
    // queuePublish nulls its timer BEFORE publish() runs, so a frame arriving
    // while publish is inside the playlist fetch starts a second publish beside
    // the first. In the steady state that fetch resolves in a microtask and
    // nothing interleaves, which is why no other case here catches it — but the
    // moment the playlist changes there is a real request in flight, and both
    // publishes read an identifier neither has recorded yet: two identical
    // requests, both emitting, and if the first is slower the OLDER frame
    // broadcasts last.
    playlistDelayMs = 250;
    burstOn = false;
    heartbeatOn = false;
    await streaming();

    push(frame(WIRE.playlist, PLAYLIST_FRAME)); // the change → one playlist read
    await until(() => playlistReadAt.length === 1, "the playlist read to reach the stub");
    // Frames keep arriving while it is in flight. A service does not pause.
    for (let i = 0; i < 5; i++) {
      push(frame(WIRE.slide, { current: { text: `line ${i}`, notes: "" }, next: null }));
      await sleep(30);
    }
    await until(() => status().nextServiceItem === "Message", "the delayed playlist to land");
    await sleep(PUBLISH_SETTLE_MS);

    assert.equal(
      playlistReadAt.length,
      1,
      `one playlist change cost ${playlistReadAt.length} identical requests — publishes ran ` +
        "concurrently across the fetch, each reading an identifier the other had not recorded",
    );
    // And nothing was dropped to get there: re-queued, not discarded.
    assert.equal(
      status().currentSlideText,
      "line 4",
      "the frames that arrived during the fetch were dropped rather than re-queued",
    );
  });

  it("publishes the NEW run's frame when a restart lands inside the playlist read", async () => {
    // GUARD. The old run is parked in publish(), on the playlist read. A restart
    // (stop then start, as the manager does on a repoint) dials again, and the
    // new stream's frames arrive while that read is still out: the publisher is
    // busy, so they queue a re-run. When the old read lands, its publish is
    // stale and returns without emitting. Ending the loop there because the run
    // it STARTED for is gone drops the re-run with it, and the new machine's
    // displays stay on OFFLINE until the next slide or timer frame.
    holdPlaylist = true;
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(frame(WIRE.playlist, PLAYLIST_FRAME)); // the change -> one playlist read, parked
    await until(() => heldPlaylist.length === 1, "the playlist read to park on the stub");

    propresenterService.stop();
    propresenterService.start();
    await until(() => subscribes().length === 2 && streams.length === 1, "the new run's stream");
    push(frame(WIRE.slide, { current: { text: "new machine", notes: "" }, next: null }));
    await until(() => inner(propresenterService).publishAgain, "the new frame to queue behind the busy publisher");

    releasePlaylist(); // the old run's read lands, stale
    await sleep(PUBLISH_SETTLE_MS * 3);

    assert.equal(
      status().currentSlideText,
      "new machine",
      "the new run's frame was queued behind the old run's playlist read and then " +
        "dropped with it: the displays stay blank until the next slide",
    );
  });

  it("a re-run the old stream queued does not publish the new run's empty frames", async () => {
    // GUARD. The other half of the case above: a re-run queued by the stream
    // being LEFT must die with it. Carried across the restart, it publishes the
    // new run's frames before its stream has sent any, which is a connected
    // payload with nothing in it over the OFFLINE that stop() just published.
    holdPlaylist = true;
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(frame(WIRE.playlist, PLAYLIST_FRAME)); // the change -> one playlist read, parked
    await until(() => heldPlaylist.length === 1, "the playlist read to park on the stub");
    push(frame(WIRE.slide, SLIDE_FRAME)); // queues a re-run behind it
    await until(() => inner(propresenterService).publishAgain, "the old frame to queue behind the busy publisher");

    propresenterService.stop();
    propresenterService.start();
    await until(() => subscribes().length === 2 && streams.length === 1, "the new run's stream");
    published = [];
    releasePlaylist(); // the old run's read lands, stale
    await sleep(PUBLISH_SETTLE_MS * 3);

    assert.deepEqual(
      published,
      [],
      "a re-run queued by the old stream survived the restart and published the new run before its stream said anything",
    );
  });

  it("a publish that throws is logged once, and never escapes as an unhandled rejection", async () => {
    // GUARD. The coalescing timer fires publishSerially() with nothing to catch
    // what it returns, so a throw anywhere in publish (here: the emit listener the
    // manager attaches) was an unhandled rejection, which ends the process.
    const escaped: unknown[] = [];
    const onEscape = (reason: unknown): void => void escaped.push(reason);
    process.on("unhandledRejection", onEscape);
    const svc = propresenterService as unknown as { onEmitCb: (() => void) | null };
    const before = svc.onEmitCb;
    propresenterService.setEmitListener(() => {
      throw new Error("listener boom");
    });
    try {
      burstOn = false;
      heartbeatOn = false;
      await streaming();
      for (let i = 0; i < 3; i++) {
        push(frame(WIRE.slide, { current: { text: `throwing ${i}`, notes: "" }, next: null }));
        await until(() => status().currentSlideText === `throwing ${i}`, `frame ${i} to publish`);
        await sleep(PUBLISH_SETTLE_MS);
      }
    } finally {
      svc.onEmitCb = before;
      process.off("unhandledRejection", onEscape);
    }

    assert.deepEqual(escaped.map(String), [], "a throwing publish escaped as an unhandled rejection");
    assert.deepEqual(
      loggedMatching(/publishing status frames:/),
      ["[propresenter] publishing status frames: listener boom"],
      "the failure was not logged on a tagged line exactly once across three frames",
    );
  });

  it("collapses a slide advance into ONE frame, never the mismatched half of one", async () => {
    // A slide advance is status/slide AND presentation/slide_index, sent as two
    // frames. Publishing between them broadcasts the new words against the
    // previous index — wrong section, wrong progress — and because the channel
    // is change-driven that frame really does reach every display and sits
    // there until something else changes.
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(
      frame(WIRE.active, presentationDoc()) +
        frame(WIRE.slide, SLIDE_FRAME) +
        frame(WIRE.slideIndex, SLIDE_INDEX_FRAME),
    );
    await until(() => status().slideIndex === 2, "the first slide to publish");
    await sleep(PUBLISH_SETTLE_MS);
    published = [];

    // The advance, as ProPresenter sends it.
    push(frame(WIRE.slide, ADVANCED_SLIDE) + frame(WIRE.slideIndex, ADVANCED_INDEX));
    await until(() => status().slideIndex === 4, "the advance to publish");
    await sleep(PUBLISH_SETTLE_MS);

    assert.deepEqual(
      published.map((f) => [f.currentSlideText, f.slideIndex, f.currentSection?.name]),
      [["chorus one", 4, "Chorus 1"]],
      "the advance reached the channel as more than one frame, and the first of " +
        "them carries the new slide text against the previous index and section",
    );
  });
});

// ── A frame this app cannot read ─────────────────────────────────────────────

describe("a frame that will not parse", () => {
  /** One block the reader frames correctly and JSON.parse cannot finish. */
  const truncated = (event: string): string =>
    `event: ${event}\r\ndata: {"current":{"text":\r\n\r\n`;

  it("says which endpoint, why, and from where — once per stream", async () => {
    // The degrade is right: one endpoint going stale must not drop a healthy
    // stream. The message is the deliverable. Without the reason an operator
    // cannot tell a truncated frame from a schema change, without the address
    // they cannot tell which auditorium, and without the once-per-stream bound
    // a schema change writes a line per slide advance for the whole service.
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    for (let i = 0; i < 4; i++) {
      push(truncated(WIRE.slide));
      await sleep(20);
    }
    // Everything else still lands: the stream was not dropped over it.
    push(frame(WIRE.active, presentationDoc()) + frame(WIRE.slideIndex, SLIDE_INDEX_FRAME));
    await until(() => status().slideCount != null, "the readable frames to publish");

    const lines = loggedMatching(/unreadable/);
    assert.equal(
      lines.length,
      1,
      `logged ${lines.length} times, not once — a malformed frame arrives on every ` +
        `slide advance: ${JSON.stringify(lines)}`,
    );
    assert.match(
      lines[0],
      /^\[propresenter\] unreadable status\/slide frame from 127\.0\.0\.1:\d+ \(.+\) —/,
      "the line does not carry the endpoint, the address and the reason",
    );
    assert.match(lines[0], /JSON/, "the parse error itself is not in the line");
    assert.equal(streams.length, 1, "an unreadable frame dropped the whole stream");
    assert.equal(status().slideCount, TOTAL_SLIDES);
  });

  it("BLANKS the document it could not read, rather than keeping the last one", async () => {
    // GUARD. The old degrade kept whatever was already filed under the endpoint,
    // which the comment described as "that field simply ceasing to advance". For
    // `presentation/current` that is false, and the difference matters on a stage
    // display: the section name, the SLIDE COUNT and the progress all come out of
    // that one 14KB document, and `presentation/slide_index` keeps arriving
    // beside it. Held, they describe slide 9 of the previous document's 6 —
    // confidently wrong rather than stale.
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(frame(WIRE.active, presentationDoc()) + frame(WIRE.slideIndex, SLIDE_INDEX_FRAME));
    await until(() => status().slideCount === TOTAL_SLIDES, "the good document to publish");
    assert.deepEqual(status().currentSection, { name: "Verse 1", colorHex: "#ff0000" });

    // The next document arrives truncated, and the slide index goes on advancing.
    push(truncated(WIRE.active));
    await until(() => status().slideCount === null, "the blanked document to publish", 2000);

    const s = status();
    assert.equal(s.slideCount, null, "the previous presentation's slide count survived an unreadable frame");
    assert.equal(s.currentSection, null, "the previous presentation's section survived an unreadable frame");
    assert.equal(streams.length, 1, "an unreadable frame dropped the whole stream");
    assert.equal(loggedMatching(/unreadable/).length, 1, "the blank was not reported");
  });

  it("says it again for a different endpoint, and again on a new stream", async () => {
    // Per endpoint, because a schema change on the document must not be hidden
    // by one on the slide; and per stream, because a re-dial is a fresh chance
    // for the operator to see it.
    burstOn = false;
    heartbeatOn = false;
    Object.defineProperty(propresenterService, "reconnectBaseMs", {
      get: () => 30,
      configurable: true,
    });
    try {
      await streaming();
      push(truncated(WIRE.slide) + truncated(WIRE.timers));
      await until(() => loggedMatching(/unreadable/).length === 2, "both endpoints to be reported");

      for (const st of streams) st.end();
      await until(() => subscribes().length >= 2, "the stream to be re-dialled");
      await until(() => streams.length === 1, "the new stream to be held");
      push(truncated(WIRE.slide));
      await until(() => loggedMatching(/unreadable/).length === 3, "the new stream to report it too");
    } finally {
      delete (propresenterService as unknown as Record<string, unknown>).reconnectBaseMs;
    }
  });
});

// ── The buffer cap ───────────────────────────────────────────────────────────

describe("the presentation document against the reader's buffer cap", () => {
  it("delivers a document larger than the shared default cap", async () => {
    // presentation/active carries every group, slide, note and arrangement. The
    // shared reader DROPS an unterminated run once it passes its cap, so a cap
    // below the real document size loses the one frame that drives sections,
    // slide count and progress — silently, with the rest of the panel alive.
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    const big = presentationDoc(SSE_MAX_BUFFER + 50_000);
    assert.ok(
      JSON.stringify(big).length > SSE_MAX_BUFFER,
      "the fixture is not actually bigger than the default cap",
    );
    push(frame(WIRE.slide, SLIDE_FRAME));
    push(frame(WIRE.active, big));
    await until(() => status().slideCount != null, "the oversized document to publish");
    assert.equal(status().slideCount, TOTAL_SLIDES);
  });
});

// ── The playlist that cannot be read ─────────────────────────────────────────

describe("a playlist identifier", () => {
  it("goes into the request path encoded, never as path or query syntax", async () => {
    // GUARD. The identifier comes off the wire; a `/` or `?` in it, interpolated
    // raw, asks ProPresenter for a different resource than the playlist named.
    const odd = "a/b?c";
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(
      frame(WIRE.playlist, {
        ...PLAYLIST_FRAME,
        presentation: { ...PLAYLIST_FRAME.presentation, playlist: { uuid: odd, name: "Odd", index: 0 } },
      }),
    );
    await until(() => playlistReadAt.length === 1, "the playlist read to reach the stub");
    assert.deepEqual(
      seen.filter((l) => l.startsWith("GET /v1/playlist/") && l !== "GET /v1/playlist/active"),
      ["GET /v1/playlist/a%2Fb%3Fc"],
      "the playlist identifier went into the path unencoded",
    );
  });
});

describe("a playlist the API refuses", () => {
  /** Every `/v1/playlist/<uuid>` read — NOT `/v1/playlist/active`, which is a frame. */
  const playlistReads = (): string[] => seen.filter((s) => s === `GET /v1/playlist/${PLAYLIST_UUID}`);

  /** Push one playlist frame and wait for the publish it causes to settle. */
  async function frameAndSettle(): Promise<void> {
    push(frame(WIRE.playlist, PLAYLIST_FRAME));
    await sleep(PUBLISH_SETTLE_MS);
  }

  /** Push the playlist frame and wait for the failed read to LAND: the service sets its back-off
   *  deadline when it has handled the answer. How long the read takes is the machine's load, so
   *  this is what a case waits on before asserting about the read; `frameAndSettle` stays only
   *  for frames that must change nothing (an absence cannot be waited into being true). */
  async function firstFailureLands(): Promise<void> {
    push(frame(WIRE.playlist, PLAYLIST_FRAME));
    await until(() => inner(propresenterService).playlistRetryAt > 0, "the broken playlist's failure to be recorded");
  }

  it("is read once, not once per frame, for as long as it keeps failing", async () => {
    // The bug: the uuid was recorded only on the success path, so the "has the
    // playlist changed?" guard never became false and the read went out again on
    // every single cycle, for ever. A Planning Center linked playlist answers 404
    // here, so the failing branch is a normal Sunday and not an outage.
    playlistStatus = 404;
    burstOn = false;
    heartbeatOn = false;
    await streaming();

    await firstFailureLands();
    for (let i = 0; i < 7; i++) await frameAndSettle();

    assert.deepEqual(
      playlistReads(),
      [`GET /v1/playlist/${PLAYLIST_UUID}`],
      `a playlist that 404s was read ${playlistReads().length} times in eight frames — ` +
        "the failure is not recorded, so it is retried for ever with no back-off",
    );
  });

  it("says so once, with the reason and the address", async () => {
    playlistStatus = 404;
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    await firstFailureLands();
    for (let i = 0; i < 3; i++) await frameAndSettle();

    const lines = loggedMatching(/playlist unreadable/);
    assert.equal(lines.length, 1, `logged ${lines.length} times, not once`);
    assert.match(lines[0], /HTTP 404/);
    assert.match(lines[0], /127\.0\.0\.1:/);
    assert.match(lines[0], /retrying in 30s/);
  });

  it("still publishes everything else, with no next item", async () => {
    // The read is not rethrown: failing the whole status frame because one
    // optional field could not be resolved would blank the slide and the timers
    // with it. The failure comes back as `nextServiceItem: null`.
    playlistStatus = 404;
    await streaming();
    await until(() => status().currentSlideText === "line one", "the burst to publish");
    const s = status();
    assert.equal(s.currentServiceItem, "Opening Song");
    assert.equal(s.nextServiceItem, null);
    assert.equal(s.slideCount, TOTAL_SLIDES, "the rest of the frame was lost with the playlist");
  });

  it("does retry once the back-off comes due, and recovers", async () => {
    // The consumer half: the deadline is written here rather than waited out, so
    // this covers the `retryDue` read and the clearing on success. The producer
    // that sets the deadline is guarded separately above.
    playlistStatus = 404;
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    await firstFailureLands();
    assert.equal(playlistReads().length, 1);

    // Bring the retry forward rather than waiting thirty seconds for it.
    inner(propresenterService).playlistRetryAt = Date.now() - 1;
    playlistStatus = 200;
    push(frame(WIRE.playlist, PLAYLIST_FRAME));
    await until(() => status().nextServiceItem === "Message", "the recovered playlist to publish");
    assert.equal(playlistReads().length, 2, "the back-off never came due — one failure is permanent");

    // Recovered: the back-off is cleared, so the cache is a cache again.
    for (let i = 0; i < 4; i++) await frameAndSettle();
    assert.equal(playlistReads().length, 2, "a recovered playlist is being re-read every frame");
  });

  it("sets the deadline itself, doubles it, and stops at the ceiling", async () => {
    // The producer half. resolveServiceItems SETS playlistRetryAt and reads it
    // one frame later; the case above writes the field itself, so it exercises
    // only the read half — replacing the line that sets the deadline with
    // `= 0` left all of this file green. Here the deadline the service sets is
    // read at the moment it is set (a setter on the instance sees the value and
    // the clock in the same synchronous step, so a loaded machine cannot skew
    // it), and each retry is then brought due by hand rather than waited out.
    // The old form let real deadlines elapse and timed the gaps between reads,
    // which a slow read or a busy machine moves by hundreds of ms.
    //
    // A Planning Center linked playlist 404s, which the docs describe as the
    // normal Sunday, so a producer that never comes due is not an edge case: it
    // is the next-item name staying null for the rest of the run.
    const BASE = 200;
    const CEILING = 500; // reached at the third failure — 200, 400, 800 capped
    playlistStatus = 404;
    burstOn = false;
    heartbeatOn = false;
    await streaming();

    const svc = inner(propresenterService);
    svc.playlistRetryBaseMs = BASE;
    svc.playlistRetryMaxMs = CEILING;
    let deadline = svc.playlistRetryAt;
    const setBy: number[] = [];
    Object.defineProperty(svc, "playlistRetryAt", {
      configurable: true,
      get: () => deadline,
      set: (v: number) => {
        if (v > 0) setBy.push(v - Date.now());
        deadline = v;
      },
    });
    try {
      for (let n = 0; n < 4; n++) {
        push(frame(WIRE.playlist, PLAYLIST_FRAME));
        await until(() => setBy.length === n + 1, `failure ${n + 1} to set its deadline`);
        deadline = Date.now() - 1; // due now; the service's own write above is what is under test
      }
    } finally {
      delete (svc as { playlistRetryAt?: number }).playlistRetryAt;
      svc.playlistRetryAt = 0;
      svc.playlistRetryBaseMs = 30_000;
      svc.playlistRetryMaxMs = 10 * 60_000;
    }

    const wanted = [BASE, BASE * 2, CEILING, CEILING];
    wanted.forEach((want, i) => {
      // Read in the same tick as the write, so only the clock's own tick can separate them.
      const why =
        `the deadline set by failure ${i + 1} was ${setBy[i]}ms away, not ${want}ms. ` +
        `All four: ${setBy.join(", ")}ms, against ${wanted.join(", ")}ms — ` +
        "the deadline is set by resolveServiceItems, doubles per consecutive " +
        "failure, and stops at the ceiling rather than reaching 800 and 1600";
      assert.ok(setBy[i] <= want && setBy[i] >= want - 5, why);
    });
  });

  it("a DIFFERENT playlist is read at once, not after the broken one's back-off", async () => {
    // The operator switching to a readable playlist must not be made to wait out
    // a timer set by the one that failed.
    playlistStatus = 404;
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    await firstFailureLands();
    assert.equal(playlistReads().length, 1);

    playlistStatus = 200;
    const other = "44444444-4444-4444-8444-444444444444";
    push(
      frame(WIRE.playlist, {
        presentation: {
          playlist: { uuid: other, name: "Second", index: 4 },
          item: { uuid: "i-1", name: "Opening Song", index: 1 },
        },
      }),
    );
    await until(
      () => seen.includes(`GET /v1/playlist/${other}`),
      "the new playlist to be read immediately",
    );
  });
});

// ── Multi-instance ───────────────────────────────────────────────────────────

describe("two auditoriums, each on its own stream", () => {
  it("a second instance that is off does not disturb the first", async () => {
    await streaming();
    // Port 9 is discard: nothing listens, which is a booth machine switched off.
    propresenterManager.apply("Main", [
      { id: "overflow", name: "Overflow", host: "127.0.0.1", port: 9, enabled: true },
    ]);
    await sleep(150);
    push(frame(WIRE.slide, { current: { text: "still here", notes: "" }, next: null }));
    await until(
      () => status().currentSlideText === "still here",
      "the reachable instance to keep publishing",
    );
    assert.equal(streams.length, 1, "the primary's stream was dropped by the other instance");
    assert.equal(propresenterManager.getInstancesDto().status.overflow?.connected, false);
    assert.equal(propresenterManager.getInstancesDto().status.default.connected, true);
  });

  it("an extra instance says it is CONNECTING, not polling", async () => {
    // The point of this branch is that it does not poll. The stream path reports
    // "Streaming from" and the fallback reports "Connected to"; the connecting
    // state for an extra instance still said "Polling", which is the one thing
    // it never does.
    propresenterManager.apply("Main", [
      { id: "overflow", name: "Overflow", host: "127.0.0.1", port, enabled: true },
    ]);
    assert.deepEqual(propresenterManager.getInstancesDto().conn.overflow, {
      state: "connecting",
      message: `Connecting to 127.0.0.1:${port}`,
    });
    // And it really is transient — the stream replaces it with its own.
    await until(
      () =>
        propresenterManager.getInstancesDto().conn.overflow?.message ===
        `Streaming from 127.0.0.1:${port}`,
      "the stream to replace the connecting message",
    );
  });

  it("an extra instance switched off and on again ends on Streaming from, not Connecting", async () => {
    // GUARD. The apply pass writes "Connecting to h:p" and calls start(); the
    // service is what takes that back by reporting "Streaming from h:p" when the
    // stream comes up. Across a disable the target never moves, so setTarget
    // returns early and nothing resets the report — the service reported the
    // IDENTICAL "Streaming from h:p" before the disable, report() dropped it as
    // a repeat, and the row sat on "Connecting to h:p" with a live, healthy
    // stream under it for the rest of the service. Off and on again is the first
    // thing anybody tries when a row looks wrong.
    const overflow = { id: "overflow", name: "Overflow", host: "127.0.0.1", port, enabled: true };
    propresenterManager.apply("Main", [overflow]);
    await until(
      () => instConn("overflow")?.message === `Streaming from 127.0.0.1:${port}`,
      "the extra instance to come up",
    );

    propresenterManager.apply("Main", [{ ...overflow, enabled: false }]);
    assert.deepEqual(instConn("overflow"), { state: "disconnected", message: null });

    propresenterManager.apply("Main", [overflow]);
    await until(() => instConn("overflow")?.state === "connected", "the re-enabled row to leave Connecting");
    assert.deepEqual(instConn("overflow"), {
      state: "connected",
      message: `Streaming from 127.0.0.1:${port}`,
    });
  });

  it("an interval-only save does not put a live extra instance back to Connecting", async () => {
    // GUARD, the other half. The applier announced "Connecting to h:p" on EVERY
    // pass, and the pass runs on every settings write. Every other integration
    // gets away with that because its configure() restarts unconditionally and
    // the service reports again; this one deliberately does not re-dial an
    // unchanged target, so the optimistic message was never taken back.
    const overflow = { id: "overflow", name: "Overflow", host: "127.0.0.1", port, enabled: true };
    propresenterManager.apply("Main", [overflow]);
    await until(
      () => instConn("overflow")?.message === `Streaming from 127.0.0.1:${port}`,
      "the extra instance to come up",
    );

    // A save that changes the FALLBACK poll interval, which the stream path does
    // not read and which must not disturb anything.
    propresenterManager.apply("Main", [{ ...overflow, pollMs: 900 }]);
    await sleep(150);

    assert.deepEqual(
      instConn("overflow"),
      { state: "connected", message: `Streaming from 127.0.0.1:${port}` },
      "a settings save left a live extra instance reading as still connecting",
    );
    assert.equal(streams.length, 1, "the interval save dropped the extra instance's stream");
  });

  it("each instance holds its own stream", async () => {
    await streaming();
    propresenterManager.apply("Main", [
      { id: "overflow", name: "Overflow", host: "127.0.0.1", port, enabled: true },
    ]);
    await until(() => streams.length === 2, "both subscriptions to be held");
    assert.equal(subscribes().length, 2);
  });
});

// ── What a ticking timer costs ───────────────────────────────────────────────
//
// THE MEASUREMENT BEHIND A DECISION NOT TO CHANGE ANYTHING. `ProTimer.time` is
// ProPresenter's own display text and is passed through verbatim, so a running
// timer is a change every second and a change is a broadcast. The OBS record
// clock and the PVP progress bar both escaped that shape by shipping an anchor
// and interpolating on the client; ProPresenter's API carries no number to
// anchor — see the four reasons on `proTimersFrom` in propresenter-service.ts.
//
// These cases exist so the cost is a number somebody measured rather than a
// number somebody remembered, and so that the day an anchor DOES become
// possible the first case goes red and makes whoever did it state the new figure.
//
// NOT COVERED HERE, and deliberately: what `time` reads for a RUNNING timer on
// real hardware. It could only be captured by starting a timer on a live booth
// machine, which is a state change on production gear. The strings below come
// from ProPresenter's published OpenAPI examples ("00:00:01", "-00:00:02",
// "00:21:43", and the schema's own "00:00:01.00") and from a read-only capture of
// `timers/current` on 21.3, which answers whole seconds for a stopped timer.

describe("what a ticking timer costs", () => {
  /** One `timers/current` frame for a countdown with `secondsLeft` to go. */
  const countdown = (secondsLeft: number, state = "running"): unknown => [
    {
      id: { uuid: "t-1", name: "Countdown", index: 0 },
      time:
        `00:${String(Math.floor(secondsLeft / 60)).padStart(2, "0")}` +
        `:${String(secondsLeft % 60).padStart(2, "0")}`,
      state,
    },
  ];

  /** Ticks measured. Short enough to run in about a second; the ten-minute
   *  figure is extrapolated from the measured ratio below rather than written
   *  down as prose, so it cannot drift away from what the code does. */
  const TICKS = 24;
  /** Seconds in the ten-minute timer the quoted figure is for. */
  const TEN_MINUTES_OF_TICKS = 600;

  it("is one broadcast to every browser per second — 600 for ten minutes", async () => {
    // Nothing else moving: no snapshot burst, no heartbeat, no slide. The only
    // thing that changes across the run is the timer's display string.
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(frame(WIRE.timers, countdown(600)));
    await until(() => status().timers.length === 1, "the first tick to publish");
    await sleep(PUBLISH_SETTLE_MS);
    published = [];

    for (let i = 1; i <= TICKS; i++) {
      push(frame(WIRE.timers, countdown(600 - i)));
      await sleep(PUBLISH_SETTLE_MS);
    }

    assert.equal(
      published.length,
      TICKS,
      `${TICKS} ticks produced ${published.length} broadcasts. If this is now ` +
        "FEWER than one per tick the timer has been anchored — which would be " +
        "good news, and means proTimersFrom's four reasons and the integration " +
        "doc need rewriting with the new figure.",
    );
    // Every frame differed only in the timer, which is the whole complaint.
    assert.deepEqual(
      published.slice(0, 3).map((f) => f.timers[0]?.time),
      ["00:09:59", "00:09:58", "00:09:57"],
      "the broadcasts do not track the ticking string",
    );
    assert.equal(
      (published.length / TICKS) * TEN_MINUTES_OF_TICKS,
      600,
      "the ten-minute figure quoted on proTimersFrom and in the integration doc is stale",
    );
  });

  it("a stopped timer costs nothing, however its own string moves", async () => {
    // The guard that keeps "a client interpolating a stopped timer forward" from
    // ever being reachable: a timer that is not advancing does not reach a
    // browser at all. Drop the `state !== "stopped"` filter in proTimersFrom and
    // every configured-but-idle timer in the booth becomes a frozen readout on
    // every display AND a broadcast every time its duration is edited.
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(frame(WIRE.timers, countdown(600, "stopped")));
    await sleep(PUBLISH_SETTLE_MS);
    // Something real, so the case is not merely measuring a stream that never
    // published anything at all.
    push(frame(WIRE.slide, SLIDE_FRAME));
    await until(() => status().currentSlideText === "line one", "the slide to publish");
    await sleep(PUBLISH_SETTLE_MS);
    assert.deepEqual(status().timers, [], "a stopped timer reached the DTO");
    published = [];

    // The stopped timer's own display string moves — an operator editing its
    // duration in ProPresenter, which really does re-send the frame.
    for (let i = 1; i <= 6; i++) {
      push(frame(WIRE.timers, countdown(600 - i, "stopped")));
      await sleep(PUBLISH_SETTLE_MS);
    }
    assert.deepEqual(
      published,
      [],
      `a stopped timer broadcast ${published.length} times: ` +
        JSON.stringify(published.map((f) => f.timers)),
    );
  });

  it("carries ProPresenter's own text through unchanged, overrun sign included", async () => {
    // Both consumers — the pp-timer layout object and the stage display header —
    // render `time` as-is. Any re-formatting here is visible on a wall, which is
    // reason 1 on proTimersFrom. "-00:00:02" is ProPresenter's own example for an
    // overrunning timer, and "00:21:43.00" carries the hundredths its schema
    // example has and its response examples do not; both must survive the trip
    // byte for byte.
    burstOn = false;
    heartbeatOn = false;
    await streaming();
    push(
      frame(WIRE.timers, [
        { id: { uuid: "t-1", name: "Countdown", index: 0 }, time: "-00:00:02", state: "overrunning" },
        { id: { uuid: "t-2", name: "Elapsed", index: 1 }, time: "00:21:43.00", state: "running" },
        { id: { uuid: "t-3", name: "Idle", index: 2 }, time: "00:03:00", state: "stopped" },
      ]),
    );
    await until(() => status().timers.length === 2, "the timers to publish");
    assert.deepEqual(status().timers, [
      { name: "Countdown", time: "-00:00:02", state: "overrunning" },
      { name: "Elapsed", time: "00:21:43.00", state: "running" },
    ]);
  });
});

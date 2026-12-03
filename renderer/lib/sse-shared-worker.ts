// Shared SSE relay — one EventSource for ALL same-origin tabs/windows on this
// machine, fanning events out to each tab's MessagePort. Collapses N tabs' N
// connections to 1, sidestepping the browser's ~6-per-origin HTTP/1.1 connection
// limit that stalls the control machine when many displays/settings tabs are open.
//
// Measured: three tabs hold three connections on the direct path and one through
// here. On the direct path the sixth tab cannot load at all — every socket is a
// long-lived stream, so its /api/state has nothing left to go out on and dies at
// the client timeout.
//
// Each tab reports the channels it renders; the worker unions them, reports that
// set to the server (so filtering still applies), attaches an EventSource listener
// per channel, and forwards each event only to the ports that asked for it.
//
// ── Why this file carries its own resilience ────────────────────────────────
// Sharing one stream makes a dropped stream WORSE, not better: on the direct path
// a dead stream costs one tab, here it would take every tab on the machine dark
// at once. So the three mechanisms api.ts has around its own EventSource are not
// optional here — they are the price of sharing, and this file went out opt-in
// until it had them.

import { HYDRATED_SET, staleByRemoval, withRemovalChannels } from "./sse-channels";
import { uid } from "./uid";
import { SSE_HEARTBEAT_EVENT, SSE_SILENCE_MS } from "../../main/types/sse";
import { SUBSCRIBE_REPORT_TIMEOUT_MS, createSubscribeReporter } from "./subscribe-reporter";

// The renderer tsconfig uses the DOM lib (self: Window), so type the shared-worker
// global locally instead of redeclaring `self` (which would conflict).
const ctx = self as unknown as { onconnect: ((e: MessageEvent) => void) | null };

const portChannels = new Map<MessagePort, Set<string>>();
const attached = new Set<string>();
/**
 * Last payload seen per hydrated channel.
 *
 * The server re-sends state on connect, but this worker connects ONCE for the
 * machine — so a tab opened afterwards is not present for any burst and would
 * render nothing on those channels until the value happened to change. On a quiet
 * channel that is minutes: a countdown simply blank on a display someone just
 * opened. api.ts solves the same problem for late-mounting components; the shared
 * path has to solve it for late-arriving TABS.
 *
 * `at` is when the frame arrived. A replay carries it, so a tab can tell a
 * cached snapshot newer than a read it joined from one older than it — see
 * "Shared reads" in api.ts.
 */
const lastPayload = new Map<string, { data: unknown; at: number }>();
let es: EventSource | null = null;
/**
 * Whether the stream is delivering, as every tab on this worker should see it.
 * Told to each tab as it connects and to all of them on every change, so a Screens
 * preview can say it is *Not live* while the stream is down. Delivering means heard
 * from within SSE_SILENCE_MS: the server's heartbeat is an event (main/types/sse.ts),
 * so a stream that is open but has gone quiet, a frozen server say, is not
 * delivering. The ping's `streamOpen` is a different question (has the browser
 * given up for good), and stays as it is.
 */
let streamDelivering = false;
let silenceTimer: ReturnType<typeof setTimeout> | null = null;

function tellStream(delivering: boolean): void {
  if (streamDelivering === delivering) return;
  streamDelivering = delivering;
  for (const port of portChannels.keys()) port.postMessage({ type: "stream", delivering });
}

/**
 * Something arrived: delivering, until SSE_SILENCE_MS passes with nothing more.
 * Then the stream is reopened, once: a connection that died without a reset never
 * errors, so nothing else would replace it. The new one arms this again only when
 * it opens or hears something, so an unreachable server costs one reopen per
 * stall, not one every 50 s.
 */
function heard(): void {
  tellStream(true);
  if (silenceTimer) clearTimeout(silenceTimer);
  silenceTimer = setTimeout(() => {
    silenceTimer = null;
    tellStream(false);
    es?.close();
    es = null;
    ensureEs();
    report();
  }, SSE_SILENCE_MS);
}

function lost(): void {
  if (silenceTimer) clearTimeout(silenceTimer);
  silenceTimer = null;
  tellStream(false);
}
// One stable id for the shared connection (insecure-context safe — uid() has the fallback).
const cid = uid("sw");

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
let reconnectDelayMs = RECONNECT_MIN_MS;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

/** Every channel a port asked for, and the removal channel of each frame the
 *  cache still holds for replay (see REMOVAL_CHANNELS). */
function union(): string[] {
  const u = new Set<string>();
  for (const set of portChannels.values()) for (const c of set) u.add(c);
  return withRemovalChannels(u, lastPayload.keys());
}

/**
 * Attach a listener for every channel reported, and for every frame the cache
 * holds whether or not a port still reads it. The server re-sends each
 * hydrated channel when a stream connects, unfiltered, so a new stream's burst
 * refreshes a frame kept for the next reader; without the listener it was
 * dropped, and a page opened after the gap was replayed the frame from before
 * it. Listening asks the server for nothing: union() is what is reported.
 */
function attachAll(): void {
  for (const c of union()) attach(c);
  for (const c of lastPayload.keys()) attach(c);
}

function fanout(channel: string, data: unknown): void {
  for (const [port, chans] of portChannels) {
    if (chans.has(channel)) port.postMessage({ channel, data });
  }
}

function attach(channel: string): void {
  if (attached.has(channel) || !es) return;
  attached.add(channel);
  es.addEventListener(channel, (e) => {
    try {
      const data = JSON.parse((e as MessageEvent).data);
      if (HYDRATED_SET.has(channel)) lastPayload.set(channel, { data, at: Date.now() });
      // A record removed: its frame is no longer anybody's current state.
      const stale = staleByRemoval(channel, data, (h) => lastPayload.get(h)?.data);
      if (stale) lastPayload.delete(stale);
      fanout(channel, data);
    } catch {
      /* malformed frame — ignore */
    }
  });
}

/**
 * Replay cached state to one port, for the channels it just asked for.
 *
 * Flagged `replay: true` — api.ts's worker `onmessage` reads exactly that field
 * ("`replay` is the worker's word for 'this is the cached snapshot, not
 * something the server just sent'") to set `onNotification`'s `replayed`
 * argument. Without it, every replay posted here was indistinguishable from a
 * live push once it reached a subscriber, which is the shared-worker transport
 * this app uses by default (`sharedSse`) — so every `replayed`-aware guard in
 * the renderer (the update lock among them) silently never saw one true.
 *
 * `at` is when the cached frame arrived — see "Shared reads" in api.ts.
 */
function replayTo(port: MessagePort, channels: Iterable<string>): void {
  for (const c of channels) {
    if (!HYDRATED_SET.has(c)) continue;
    const cached = lastPayload.get(c);
    if (!cached) continue;
    port.postMessage({ channel: c, data: cached.data, replay: true, at: cached.at });
  }
}

// One report in flight at a time — see subscribe-reporter.ts for why a parallel
// burst lets a stale report land last and drop channels added after it.
const reporter = createSubscribeReporter(
  union,
  (channels) => {
    // Tabs waiting to hear that the server has their channels (api.ts whenSubscribed):
    // answered by this report, which starts after they asked.
    const answering = awaitingAck.splice(0);
    return fetch("/api/events/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cid, channels }),
      // Without it, a request that hangs holds back every later report.
      signal: AbortSignal.timeout(SUBSCRIBE_REPORT_TIMEOUT_MS),
    }).then((res) => {
      if (!res.ok) throw new Error(`subscribe answered ${res.status}`);
      for (const a of answering) a.port.postMessage({ type: "subscribed", ack: a.ack });
      return res;
    }, (err: unknown) => {
      awaitingAck.push(...answering);
      throw err;
    });
  },
  // Filtering is an optimization — a failed report just means the old filter (or
  // send-all) stays until the next report.
  (err) => console.warn("[sse-worker] subscribe report failed", err),
);

/** Tabs waiting for a report to be acknowledged, with the token each sent. */
const awaitingAck: { port: MessagePort; ack: unknown }[] = [];

function report(): void {
  ensureEs();
  attachAll();
  reporter.report();
}

/**
 * Reopen a stream the browser has given up on, backing off so a server that is
 * still down is not hammered.
 *
 * EventSource retries on its own while it is CONNECTING; CLOSED means it has
 * stopped for good and nothing else would ever reopen it. That is what a display
 * looks like when it "stops updating" after a server restart — and here it would
 * be every display on the machine at once.
 */
function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_MS);
    ensureEs();
    report();
  }, reconnectDelayMs);
}

function ensureEs(): void {
  if (es && es.readyState !== EventSource.CLOSED) return;
  es = new EventSource(`/api/events?cid=${encodeURIComponent(cid)}`);
  attached.clear();
  es.onopen = () => {
    // A successful connect earns the short delay back, so one blip does not leave
    // the machine on a 30s cadence for the rest of the service.
    reconnectDelayMs = RECONNECT_MIN_MS;
    heard();
    report(); // re-report + re-attach after every (re)connect
  };
  es.onerror = () => {
    lost();
    if (es?.readyState === EventSource.CLOSED) scheduleReconnect();
  };
  es.addEventListener(SSE_HEARTBEAT_EVENT, heard);
  attachAll();
}

ctx.onconnect = (e: MessageEvent) => {
  const port = e.ports[0];
  portChannels.set(port, new Set());
  port.onmessage = (ev: MessageEvent) => {
    const m = ev.data as { type?: string; channels?: string[]; ack?: unknown };
    if (m.type === "subscribe") {
      const wanted = new Set(m.channels ?? []);
      const previous = portChannels.get(port) ?? new Set<string>();
      portChannels.set(port, wanted);
      if (m.ack !== undefined) awaitingAck.push({ port, ack: m.ack });
      report();
      // Only what this port did not already have, so a re-subscribe (which happens
      // on every mount and unmount) does not re-deliver state it is already showing.
      //
      // This is necessarily a PORT-WIDE union across every callback the tab
      // holds, not a per-callback fact — a channel a persistent subscriber (the
      // context bar's own pco:live, held for the tab's whole life) already wanted
      // stays out of `added` even though it is brand new to whatever JUST asked
      // for it. That gap is real and is not this function's to close: api.ts's
      // `onNotification` also replays from ITS OWN cache to every new callback
      // directly, on both transports, which is what catches a new subscriber
      // arriving after this port's set has already settled.
      replayTo(port, [...wanted].filter((c) => !previous.has(c)));
    } else if (m.type === "wake") {
      // A tab became visible. A kiosk can sit untouched for days, and the machine
      // may have slept with the stream closed underneath it; do not make it wait
      // out the backoff.
      if (!es || es.readyState === EventSource.CLOSED) {
        reconnectDelayMs = RECONNECT_MIN_MS;
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        ensureEs();
        report();
      }
    } else if (m.type === "ping") {
      // Liveness, answered with the stream's ACTUAL state rather than a bare
      // ack. A worker that is alive but whose EventSource died is exactly the
      // failure that kept this off by default: every tab on the machine went
      // quietly stale, and none of them could tell. A pong that carries
      // `streamOpen: false` lets a tab give up on the worker and reconnect
      // directly instead of waiting for news that is never coming.
      port.postMessage({
        type: "pong",
        streamOpen: !!es && es.readyState !== EventSource.CLOSED,
      });
    } else if (m.type === "bye") {
      // Best-effort cleanup when a tab unloads (ports have no reliable close event).
      portChannels.delete(port);
      for (let i = awaitingAck.length - 1; i >= 0; i--) if (awaitingAck[i].port === port) awaitingAck.splice(i, 1);
      report();
    }
  };
  port.start();
  // Which client id the shared stream carries: a page that holds something only while
  // connected (a Q-SYS momentary's lease) names it, so the stream closing ends it.
  port.postMessage({ type: "cid", cid });
  port.postMessage({ type: "stream", delivering: streamDelivering });
  ensureEs();
  report();
};

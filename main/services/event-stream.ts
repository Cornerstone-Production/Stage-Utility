// The event transport: the SSE stream, the polling transport that reads the same
// broadcasts out of a replay buffer, the connect-time hello burst both send, the
// heartbeat that reaps a dead stream, and the subscriber counts the broadcaster's
// producers ask. remote-server.ts keeps the lifecycle, the gates and the dispatch,
// and hands the three /api/events routes to the functions at the foot of this file.

import { scrub, scrubError } from "./scrub.js";
import { cutText } from "../types/is-record.js";
import * as http from "http";

import {
  addBroadcastListener,
  setNamedSubscriberCheck,
  setSubscriberCheck,
  setSubscriberCount,
  subscriptionsChanged,
} from "./broadcaster.js";
import { EventPollHub, serializePollResponse, type PollFrame } from "./event-poll.js";
import { ChannelReports, MAX_CID_LENGTH, MAX_SUBSCRIBE_BODY_BYTES, usableCid } from "./channel-reports.js";

import { displayHeartbeat, presenceSnapshot, setKnownOutputIds } from "./display-presence.js";
import type { VideoPlaybackReport } from "../types/video.js";
import { livePoller } from "./live-poller.js";
import { hostNames } from "./host-names.js";
import { integrationManager } from "./integration-manager.js";
import { obsService } from "./obs-service.js";
import { resiDevices } from "./resi-devices.js";
import { resiFeeds } from "./resi-feeds.js";
import { resiService } from "./resi-service.js";
import { youtubeService } from "./youtube-service.js";
import { pvpService } from "./pvp-service.js";
import { reaperService } from "./reaper-service.js";
import { scoresService } from "./scores-service.js";
import { oscManager } from "./osc-manager.js";
import { signalStore } from "./signal-store.js";
import { propresenterService, propresenterManager } from "./propresenter-service.js";
import { sensourceService } from "./sensource-service.js";
import { smaartService } from "./smaart-service.js";
import { splRecorder } from "./spl-recorder.js";
import { attendanceRecorder } from "./attendance-recorder.js";
import { serviceTimelineRecorder } from "./service-timeline-recorder.js";
import { overlaidTimeline } from "./history-item-times.js";
import { baptismTimerService } from "./baptism-timer-service.js";
import { videoService } from "./video/video-service.js";
import { parseVideoReports } from "./video/playback-health.js";
import { stageController } from "./stage-controller.js";
import { CHARGER_BAYS_CHANNEL, WIRELESS_STATUS_CHANNEL } from "../types/devices.js";
import { updater } from "./updater.js";
import { SERVER_VERSION } from "./server-version.js";
import { error, json, queryNumber, readBodyOrEmpty } from "./routes/context.js";
import { recordDisplayScreen } from "./kiosk-devices-store.js";
import { messagesService } from "./messages-service.js";
import { MESSAGES_CHANNEL } from "../types/messages.js";
import { HOME_SNOOZES_CHANNEL } from "../types/home-snoozes.js";
import { BOARDS_CHANGED_CHANNEL } from "../types/boards-changed.js";
import { boardsChangedState } from "./boards-changed.js";
import { homeSnoozes } from "./home-snoozes.js";
import { TRENDS_PREFS_CHANNEL } from "../types/trends-prefs.js";
import { trendsPrefs } from "./trends-prefs.js";
import { SERVICECUE_LISTS_CHANNEL } from "../types/servicecue-lists.js";
import { serviceCueListsState } from "./servicecue-lists-changed.js";
import { calendarBroadcaster, CALENDAR_CHANNEL } from "./calendar-broadcaster.js";
import { SSE_HEARTBEAT_FRAME, SSE_HEARTBEAT_MS } from "../types/sse.js";
import { plural } from "./plural.js";
import { RepeatLog } from "./repeat-log.js";
import { armTimeout, cleared, clearedInterval } from "./timers.js";

/**
 * `POST /api/displays/presence`'s own heartbeat body — extracted so its
 * shape is provable without a live server: the display heartbeat itself
 * lands FIRST and unconditionally, a screen-size read that fails is logged
 * and discarded (nothing downstream reads it to decide anything), and a
 * `video` field refused whole by parseVideoReports (or simply absent) never
 * blocks either of those — it reads exactly like an empty one.
 *
 * `deps` defaults to the real side effects; a test hands in spies to prove
 * each of the three happens, and that a malformed `video` still counts the
 * heartbeat rather than skipping the whole call.
 */
export function handlePresenceHeartbeat(
  outputId: string,
  body: Record<string, unknown>,
  deps: {
    heartbeat: (outputId: string) => void;
    recordScreen: (outputId: string, deviceId: unknown, screen: unknown) => Promise<Error | null>;
    recordVideo: (outputId: string, reports: VideoPlaybackReport[]) => void;
  } = {
    heartbeat: displayHeartbeat,
    recordScreen: recordDisplayScreen,
    recordVideo: (id, reports) => videoService.recordPlaybackReports(id, reports),
  },
): void {
  deps.heartbeat(outputId);
  // Deliberately discarded, with a log: the heartbeat itself succeeded and a
  // display that could not record its size is still a display showing the
  // right thing. Nothing reads the size to decide anything.
  void deps.recordScreen(outputId, body.deviceId, body.screen).then((failed) => {
    if (failed) console.warn("[displays] could not record screen size:", scrubError(failed));
  });
  const reports = parseVideoReports(body.video);
  if (reports && reports.length > 0) deps.recordVideo(outputId, reports);
}

// Presence publishes last-seen times only for screens that exist.
setKnownOutputIds(() => new Set((stageController.getState().outputs ?? []).map((o) => o.id)));

// SSE client set — each entry is the ServerResponse for an open /api/events stream.
const sseClients = new Set<http.ServerResponse>();

/**
 * The most event streams this process holds; the next is refused 503.
 *
 * A large install is around a hundred clients: dozens of screens, a stream per
 * operator browser (its tabs share one), Companion modules and Home Assistant.
 * A screen whose network blips holds a second stream until the heartbeat reaps
 * the first, so twice that, and some, is the headroom. The other bound is memory:
 * a stream that stops reading holds up to SSE_MAX_BUFFER_BYTES (2 MB) before it
 * is dropped, so 256 is at most 512 MB held on a Pi, where nothing bounded it.
 */
export const MAX_EVENT_STREAMS = 256;
/**
 * The most poll clients this process holds; a new cid past it is refused 503,
 * one already held keeps polling. The poll transport is for the few panels whose
 * browser cannot hold a stream, and a page load mints a new cid that is held for
 * 30 s, so 64 is a dozen panels each reloading several times inside that.
 */
export const MAX_POLL_CLIENTS = 64;

// A refusal is always news, once: the first of a run at once, then a reminder
// with the count every five minutes while refusals go on, and a line when
// clients have been taken again for two minutes. A kiosk refused in a loop all
// night is a few hundred lines, not one per attempt.
const REFUSAL_REMIND_MS = 5 * 60_000;
const streamRefusals = new RepeatLog("[events] event streams:", undefined, REFUSAL_REMIND_MS);
const pollRefusals = new RepeatLog("[events] poll clients:", undefined, REFUSAL_REMIND_MS);

/** Refuse a client past a cap: 503 with the reason, and the line, if this one is news. */
function refuse(res: http.ServerResponse, refusals: RepeatLog, what: string, reason: string): void {
  const { line } = refusals.fail(what, Date.now());
  if (line) console.warn(scrub(line));
  error(res, reason, 503);
}

/** A client was taken: ends a run of refusals once it has held. */
function taken(refusals: RepeatLog): void {
  const { line } = refusals.ok(Date.now());
  if (line) console.log(scrub(line));
}
/** The Host each stream was opened by, so turning host-name refusal on can close
 *  one a page opened by a name that is now refused. */
const sseHost = new WeakMap<http.ServerResponse, string | undefined>();
hostNames.onRefusalOn(() => {
  let closed = 0;
  for (const client of sseClients) {
    if (hostNames.answersTo(sseHost.get(client))) continue;
    dropStream(client);
    closed += 1;
  }
  if (closed > 0) console.warn(`[security] closed ${scrub(closed)} event stream(s) opened by a name now refused`);
});
/**
 * One heartbeat to every open event stream. It keeps the pipe warm, tells a page
 * its stream is still delivering (main/types/sse.ts), and exercises the write, so
 * a half-open or stalled client is dropped rather than held for good. Exported
 * for its test; startEventStream() runs it on a timer.
 */
export function writeSseHeartbeats(): void {
  for (const client of sseClients) {
    if (!sseWriteFrame(client, SSE_HEARTBEAT_FRAME)) dropStream(client);
  }
}

/** Stop sending to a stream and close it. Its close handler releases the rest:
 *  the cid's channel report, the Companion count, the subscriber recount. */
function dropStream(client: http.ServerResponse): void {
  sseClients.delete(client);
  client.destroy();
}
// If a client's un-flushed write buffer grows past this, it's stalled (asleep, wifi
// gone). Drop it rather than let its backlog grow server memory without bound — the
// broadcast loop has no backpressure otherwise.
const SSE_MAX_BUFFER_BYTES = 2_000_000;
// Per-connection channel filter. A client reports the exact channel set it renders
// (POST /api/events/subscribe, keyed by its cid); the fan-out then skips channels a
// client didn't ask for — so a mic display never receives the 4 Hz spl:metrics
// firehose it discards anyway. Absent entry = no report yet → send everything (safe
// fallback; filtering is a pure optimization, never a correctness dependency).
// A report waits a bounded time for the stream or poll client that claims it: see
// channel-reports.ts. Exported for the tests that hold it to those bounds.
const resCid = new WeakMap<http.ServerResponse, string>();
export const channelReports = new ChannelReports();
/** What holds a cid on the poll transport: one live poll client per cid, so
 *  one token does. A stream holds its cid with its own response. */
const POLL_CLAIM = "poll";

// Clients on the polling transport (`GET /api/events/poll`), which read the same
// broadcasts out of a short replay buffer instead of holding a stream open. They
// share the cid namespace with the streams above, so POST /api/events/subscribe
// filters both without knowing which transport a client is on.
const eventPoll = new EventPollHub({
  subscriptionsChanged: () => {
    noteClientCounts();
    subscriptionsChanged();
  },
  // A cid's reported channel filter outlives its stream, so drop it with the
  // client the way the stream's close handler does — otherwise every panel that
  // ever polled leaves an entry behind for the life of the process.
  onExpire: (cid) => channelReports.release(cid, POLL_CLAIM),
});

// Currently-connected Companion-module clients (SSE streams opened with the
// X-Companion-Module header / ?client=companion marker). A Set keyed by the
// response means the reported count can't drift (no double-count on a fast
// reconnect, no under-count if a close fires twice) — `.size` is always exact.
// Pushed into the integration manager so the "companion" panel shows "N connected".
const companionClients = new Set<http.ServerResponse>();

// How many clients are attached, on a tagged line: the only other evidence that a
// display dropped its stream is the display going stale. At most one line per
// COUNT_LOG_MS, and always the count it settled on. A line per connect and per
// close let a kiosk reconnecting in a loop, or a building of screens coming back
// after a restart, evict the whole 10,000-line /log ring.
const COUNT_LOG_MS = 10_000;
interface ClientCounts {
  streams: number;
  polls: number;
}
let loggedCounts: ClientCounts = { streams: 0, polls: 0 };
let countsLoggedAt = -Infinity;
let countLogTimer: ReturnType<typeof setTimeout> | null = null;

const describeCounts = (c: ClientCounts): string => `${plural(c.streams, "stream")}, ${plural(c.polls, "poll client")}`;

/** A client came or went: say the counts now, or once the window since the last line is up. */
function noteClientCounts(): void {
  if (countLogTimer) return;
  const wait = countsLoggedAt + COUNT_LOG_MS - Date.now();
  if (wait <= 0) {
    logClientCounts();
    return;
  }
  countLogTimer = armTimeout(() => {
    countLogTimer = null;
    logClientCounts();
  }, wait);
  countLogTimer.unref?.();
}

function logClientCounts(): void {
  const now: ClientCounts = { streams: sseClients.size, polls: eventPoll.clientCount() };
  if (now.streams === loggedCounts.streams && now.polls === loggedCounts.polls) return;
  console.log(`[events] ${scrub(describeCounts(now))} (was ${scrub(describeCounts(loggedCounts))})`);
  loggedCounts = now;
  countsLoggedAt = Date.now();
}

// Which browser a client is, once, on /log: the poll transport exists because some
// panel browsers cannot hold a stream, and the only way to learn which engine is
// the User-Agent it sends. A start line per connection would be the flood the
// count line above was throttled against, so a given (transport, User-Agent) is
// said once per UA_REMIND_MS: every distinct browser reaches /log, a kiosk
// reconnecting in a loop does not. The map is bounded; at the cap the oldest goes.
const UA_MAX_CHARS = 120;
const UA_REMIND_MS = 10 * 60_000;
const UA_MAX_KEYS = 64;
const agentsLoggedAt = new Map<string, number>();

/** A client began: its transport and its (cut, scrubbed) User-Agent, if not said lately. */
function noteClientStart(kind: "stream" | "poll client", req: http.IncomingMessage): void {
  const raw = req.headers["user-agent"];
  const agent = scrub(cutText(raw ? raw : "unknown", UA_MAX_CHARS));
  const key = `${kind}\n${agent}`;
  const now = Date.now();
  const last = agentsLoggedAt.get(key);
  if (last !== undefined && now - last < UA_REMIND_MS) return;
  agentsLoggedAt.delete(key);
  if (agentsLoggedAt.size >= UA_MAX_KEYS) agentsLoggedAt.delete(agentsLoggedAt.keys().next().value!);
  agentsLoggedAt.set(key, now);
  console.log(`[events] ${scrub(kind)} started, browser: ${scrub(agent)}`);
}

/** Write a pre-built SSE frame. False when the client is gone or so far behind
 *  (buffered bytes over the cap) that it should be dropped: the only backpressure
 *  on the fan-out, so a slow or dead client cannot buffer without bound. */
function sseWriteFrame(res: http.ServerResponse, frame: string): boolean {
  if (res.writableEnded || res.destroyed || res.writableLength > SSE_MAX_BUFFER_BYTES) return false;
  try {
    res.write(frame);
    return true;
  } catch {
    return false;
  }
}
/** How many connected clients want this channel — a client with no reported
 *  filter wants all of them. Poll clients (`?transport=poll`) count exactly the
 *  same, keyed by the same cid: a producer that idles with nobody watching must
 *  run for a panel on the polling transport too. */
function countSubscribers(channel: string): number {
  let n = 0;
  for (const client of sseClients) {
    const cid = resCid.get(client);
    const chans = cid ? channelReports.get(cid) : undefined;
    if (!chans || chans.has(channel)) n++;
  }
  for (const cid of eventPoll.clientIds()) {
    const chans = channelReports.get(cid);
    if (!chans || chans.has(channel)) n++;
  }
  return n;
}

/** Whether any connected client (stream or poll) has EXPLICITLY named this
 *  channel in its reported filter. A client with no filter yet is not counted:
 *  see broadcaster.ts's channelNamedByClient for who needs the difference. */
export function hasNamedSubscriber(channel: string): boolean {
  for (const client of sseClients) {
    const cid = resCid.get(client);
    if (cid && channelReports.get(cid)?.has(channel)) return true;
  }
  for (const cid of eventPoll.clientIds()) {
    if (channelReports.get(cid)?.has(channel)) return true;
  }
  return false;
}
// At load, not in startEventStream(): neither needs a listening socket, a test of
// the wiring can drive handleRequest() without binding a port, and a server started
// again after a stop does not register a second broadcast listener, which sent
// every frame twice.
setNamedSubscriberCheck(hasNamedSubscriber);
const fanOut: Parameters<typeof addBroadcastListener>[0] = (channel, payload, serialized) => {
  // Poll clients collect from a replay buffer rather than a held stream.
  // A no-op when none are attached, so an appliance with only SSE clients
  // pays nothing for this.
  eventPoll.record(channel, payload, serialized);
  let frame: string | null = null; // serialize at most once, only if a client wants it
  for (const client of sseClients) {
    const cid = resCid.get(client);
    const chans = cid ? channelReports.get(cid) : undefined;
    if (chans && !chans.has(channel)) continue; // client filtered this channel out
    if (frame === null) frame = `event: ${channel}\ndata: ${serialized ?? JSON.stringify(payload)}\n\n`;
    if (!sseWriteFrame(client, frame)) dropStream(client);
  }
};
addBroadcastListener(fanOut);

/**
 * Where a hello-burst frame goes.
 *
 * An open SSE stream, or a collector the poll transport drains. One burst, two
 * transports — the snapshot a polling client receives is the same list of
 * channels in the same order, and cannot drift from the stream's because there
 * is only one list.
 */
export type EventSink = http.ServerResponse | { readonly collected: PollFrame[] };

function sseWrite(res: EventSink, event: string, data: unknown): boolean {
  const serialized = JSON.stringify(data);
  if (!(res instanceof http.ServerResponse)) {
    res.collected.push({ channel: event, serialized });
    return true;
  }
  return sseWriteFrame(res, `event: ${event}\ndata: ${serialized}\n\n`);
}

/**
 * Whether the live poll, or a recorder it feeds, may be sent as `v`. Null on their
 * channels is an answer, "no service is live", so it is not sent until the first poll
 * since the start has one: a screen that reconnects in the middle of a service keeps
 * its reading, as it did while the server was down.
 */
const known = (v: unknown): boolean => v !== null || !livePoller.liveUnknown;

/**
 * The connect-time state snapshot ("the hello burst").
 *
 * These channels otherwise broadcast only on change, so a client that has just
 * attached would render blank until something moved - on a quiet channel, days.
 * Written to whichever sink the client is on: the SSE stream writes it once at
 * connect, and the poll transport rebuilds it for any client asking with no
 * `since`. One list, so the two transports cannot drift.
 *
 * Stays in this file with every channel name written as a quoted literal on its
 * own line: hydrated-channels.test.ts reads this source as text and pins the
 * list against the client's replay list, and its scan can only see a channel
 * name that is quoted at the call. Do not write an example of the shape it
 * matches anywhere in a comment — doing so makes the scan find a channel named
 * by prose, and this comment did exactly that on its first draft.
 *
 * EXPORTED so a test can drive it against the poll transport's collecting sink
 * and read the payloads back. What a channel HYDRATES WITH is as much a
 * contract as which channels hydrate, and the source scan above can only see
 * the names — it cannot see a snapshot sent raw where every other read of the
 * same record is overlaid.
 */
export function writeHelloBurst(res: EventSink): void {
  // Advertise the running code version so a kiosk that reconnects after an
  // update/restart and sees a new version reloads itself (see useStageState).
  sseWrite(res, "server:hello", { version: SERVER_VERSION });
  // Send initial snapshots so the client is immediately in sync — these
  // channels otherwise only broadcast on change, leaving a fresh client blank.
  stageController.ensureResolvedFresh(); // fold in any device status that changed while idle
  sseWrite(res, "stage:state-changed", stageController.getState());
  const live = stageController.getLastLive();
  if (known(live)) sseWrite(res, "pco:live", live);
  sseWrite(res, "propresenter:status", propresenterService.getStatus());
  sseWrite(res, "propresenter:instances", propresenterManager.getInstancesDto());
  sseWrite(res, "spl:metrics", smaartService.getLatest());
  const spl = splRecorder.getCurrent();
  if (known(spl)) sseWrite(res, "spl:history", spl);
  const attendance = attendanceRecorder.getCurrent();
  if (known(attendance)) sseWrite(res, "attendance:history", attendance);
  const timeline = serviceTimelineRecorder.getCurrent();
  if (known(timeline)) sseWrite(res, "service-timeline:history", timeline && overlaidTimeline(timeline));
  sseWrite(res, "baptism:state", baptismTimerService.getState());
  sseWrite(res, "obs:status", obsService.getLatest());
  sseWrite(res, "reaper:status", reaperService.getLatest());
  sseWrite(res, "pvp:status", pvpService.getLatest());
  // Scores hydrate for the same reason: a display opened at half time shows
  // the score it is already at rather than waiting for the next one.
  sseWrite(res, "scores:status", scoresService.getLatest());
  // Streaming state hydrates for the same reason recording does: a display
  // that loads mid-service must show the truth immediately, not wait for
  // the next poll to notice nothing has changed.
  sseWrite(res, "resi:status", resiService.getLatest());
  sseWrite(res, "resi:devices", resiDevices.getLatest());
  sseWrite(res, "resi:feeds", resiFeeds.getLatest());
  sseWrite(res, "youtube:status", youtubeService.getLatest());
  // Update status must hydrate on (re)connect: every update ends by restarting
  // the server, which drops+reconnects this socket. Without this, the settings
  // Updates panel never learns the post-restart state and stays stuck on its
  // last-seen step ("Downloading…") until a manual refresh.
  sseWrite(res, "update:status", updater.getStatus());
  // Without this a reconnecting Companion module has blank signal variables
  // until the next evaluation — potentially days.
  sseWrite(res, "companion:signals", signalStore.all());
  sseWrite(res, "osc:feedback", oscManager.getFeedback());
  sseWrite(res, "people:count", sensourceService.getLatest());
  // Wireless telemetry only broadcasts when a reading changes, and a pack
  // sitting in a drawer changes nothing for days — so a display opening
  // mid-week would show dashes until somebody keyed a mic.
  // The LITERAL, not the constant: hydrated-channels.test.ts reads this file
  // as text to check the hydrate list against the replay list, and its regex
  // can only see a quoted channel name — passing the constant failed it,
  // correctly, because as far as the scan could tell nothing hydrated this
  // channel at all. `satisfies` keeps the two in step: change the constant
  // and this line stops compiling.
  //
  // Do not write an example of that regex's shape in a comment here. Doing
  // so once made the scan find a channel named by prose, which is the same
  // trap from the other side.
  sseWrite(res, "wireless:channels" satisfies typeof WIRELESS_STATUS_CHANNEL, stageController.wirelessChannelStatuses());
  // Charger bays, for the same reason: a pack left charging moves a percent a
  // minute and then nothing for days. The LITERAL with `satisfies`, as above.
  sseWrite(res, "wireless:chargers" satisfies typeof CHARGER_BAYS_CHANNEL, stageController.chargerBayStatuses());
  // A calendar is STATE, not an event: a display opened in the middle of a
  // month must show it at once, not sit blank until somebody moves a booking
  // — which on this channel can be days.
  // The LITERAL with `satisfies`, matching the wireless line above: the
  // hydrated-channels scan can only see a quoted channel name, and the
  // `satisfies` is what makes renaming CALENDAR_CHANNEL stop compiling here
  // rather than silently leaving this burst writing to a dead channel.
  sseWrite(res, "calendar:grid" satisfies typeof CALENDAR_CHANNEL, calendarBroadcaster.getLatest());
  sseWrite(res, "displays:presence", presenceSnapshot());
  // Feeds rarely change mid-service, so a display or the Video feeds page
  // opened after the burst would otherwise show nothing until an operator
  // happened to edit a feed. videoService.current() is SYNCHRONOUS — this
  // function cannot await — and returns the last snapshot init() or publish()
  // computed (see video-service.ts).
  sseWrite(res, "video:state", videoService.current());
  // The camera checks' results: empty until the Video feeds page has been
  // open for a moment, and cleared again when the last one closes.
  sseWrite(res, "video:probe", videoService.probeState());
  // The day's stage messages and the groups they went to. Changes only when
  // somebody sends, clears an alert or edits a group, which on a quiet Sunday
  // morning is never — so a screen that connects after the last one would
  // otherwise miss a running alert until the next message.
  // The LITERAL with `satisfies`, as with calendar:grid above: the hydrated-channels
  // scan can only see a quoted name, and renaming MESSAGES_CHANNEL must stop
  // compiling here rather than leave this burst writing to a dead channel.
  sseWrite(res, "messages:state" satisfies typeof MESSAGES_CHANNEL, messagesService.state());
  // The snoozes on Home's Needs attention. They change when an operator presses
  // Snooze or a service starts, so a Home opened after the last change would
  // show a handled problem as new until the next one.
  // The LITERAL with `satisfies`, as above.
  sseWrite(res, "home:snoozes" satisfies typeof HOME_SNOOZES_CHANNEL, homeSnoozes.state());
  // The last write to the slot boards and its place in this process's sequence.
  // Not a change to act on: a Mic slots page compares the sequence with the
  // last it saw, and re-reads every board when it missed one (a reconnect, or
  // a restart, which a restore always is).
  // The LITERAL with `satisfies`, as above.
  sseWrite(res, "boards:changed" satisfies typeof BOARDS_CHANGED_CHANNEL, boardsChangedState());
  // The metric the History Trends card plots under Sound. Chosen once and
  // standing, so a card opened after the last change would otherwise draw the
  // default until somebody chose again.
  // The LITERAL with `satisfies`, as above.
  sseWrite(res, "trends:prefs" satisfies typeof TRENDS_PREFS_CHANNEL, trendsPrefs.state());
  // The last save of the ServiceCue layouts or roles. A screen re-reads both when a
  // frame reaches it, and this one is what tells a screen that lost its stream across
  // a save (a reconnect, a restart, which a restore always is) to read them again.
  // The LITERAL with `satisfies`, as above.
  sseWrite(res, "servicecue:lists" satisfies typeof SERVICECUE_LISTS_CHANNEL, serviceCueListsState());
}

/** The hello burst as frames, for a client on the polling transport. */
function helloSnapshot(): PollFrame[] {
  const sink = { collected: [] as PollFrame[] };
  writeHelloBurst(sink);
  return sink.collected;
}

const LIVE_CHANNELS = new Set(["attendance:history", "pco:live", "service-timeline:history", "spl:history"]);
// Whoever connected before the answer is told it now, null included. Not through
// broadcast(): its other listeners act on a change, and this is none.
livePoller.onFirstAnswer(() => {
  for (const { channel, serialized } of helloSnapshot()) {
    if (LIVE_CHANNELS.has(channel)) fanOut(channel, null, serialized);
  }
});

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Install the subscriber checks and start the heartbeat. Called by
 * RemoteServer.start().
 *
 * The checks wait for start(), unlike the listener above: until they are set the
 * broadcaster answers "watched", and the integrations initialised before the
 * server starts schedule their next poll on that answer. Set at load, a producer
 * whose idle cadence is minutes (YouTube's five) would wait that long after a
 * restart before its first live poll. Setting them twice is harmless.
 */
export function startEventStream(): void {
  // Let producers idle when nothing is watching their channel: true if any client
  // is subscribed to it, or any client hasn't reported a filter yet (wants all).
  setSubscriberCheck((channel) => countSubscribers(channel) > 0);
  // The same walk, counted. A producer that names its subscriber count in the
  // log needs the number; everything else asks the boolean above.
  setSubscriberCount(countSubscribers);
  // Heartbeat: ping every open stream so idle intermediaries don't drop it and so
  // half-open/stalled clients get reaped (write fails or backs up → dropped).
  heartbeatTimer = setInterval(writeSseHeartbeats, SSE_HEARTBEAT_MS);
  heartbeatTimer.unref?.();
}

/** Stop the heartbeat and forget every poll client and reported filter. */
export function stopEventStream(): void {
  heartbeatTimer = clearedInterval(heartbeatTimer);
  countLogTimer = cleared(countLogTimer);
  agentsLoggedAt.clear();
  eventPoll.reset();
  channelReports.reset();
}

/** `GET /api/events`: open a stream, send it the hello burst and hold it. */
export function openEventStream(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  if (sseClients.size >= MAX_EVENT_STREAMS) {
    refuse(res, streamRefusals, `refused one, ${sseClients.size} are open, the most this server holds`, "too many event streams are open on this server");
    return;
  }
  taken(streamRefusals);
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no", // disable proxy buffering (nginx etc.)
  });
  writeHelloBurst(res);
  sseClients.add(res);
  sseHost.set(res, req.headers.host);
  noteClientStart("stream", req);
  noteClientCounts();
  // Correlate this stream to its client id so POST /api/events/subscribe can set
  // its channel filter. No cid (or no report yet) → the fan-out sends everything.
  // A cid no client mints (an empty or oversized one) is treated as none: the
  // stream still works, and its reports are refused the same way.
  const rawCid = url.searchParams.get("cid");
  const cid = usableCid(rawCid) ? rawCid : null;
  if (cid) {
    resCid.set(res, cid);
    // Claimed now, so a report that arrived before the stream keeps applying.
    channelReports.claim(cid, res);
  }
  // A Companion module marks its event stream so we can show a live
  // connected-client count in the integration panel. Re-broadcast the
  // integration states so the count updates everywhere immediately.
  const isCompanion =
    req.headers["x-companion-module"] != null ||
    url.searchParams.get("client") === "companion";
  if (isCompanion) {
    companionClients.add(res);
    integrationManager.setCompanionClients(companionClients.size);
  }
  req.on("close", () => {
    sseClients.delete(res);
    noteClientCounts();
    if (cid) channelReports.release(cid, res);
    if (isCompanion) {
      companionClients.delete(res);
      integrationManager.setCompanionClients(companionClients.size);
    }
    // A producer that runs no timer with nobody listening stops here.
    subscriptionsChanged();
  });
  // Announced AFTER the client is in the set, so a producer starting from
  // this can see it. A stream with no `cid` wants every channel until it
  // says otherwise, so this alone can start one.
  subscriptionsChanged();
}

/** `GET /api/events/poll`: for a browser that cannot hold the stream above. See event-poll.ts. */
export function pollEvents(req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  const cid = url.searchParams.get("cid");
  if (!usableCid(cid)) {
    error(res, `cid is required, at most ${MAX_CID_LENGTH} characters`, 400);
    return;
  }
  if (!eventPoll.holds(cid) && eventPoll.clientCount() >= MAX_POLL_CLIENTS) {
    refuse(res, pollRefusals, `refused one, ${eventPoll.clientCount()} are polling, the most this server holds`, "too many poll clients on this server");
    return;
  }
  taken(pollRefusals);
  if (!eventPoll.holds(cid)) noteClientStart("poll client", req);
  const since = queryNumber(url, "since");
  // Held while this client keeps polling; the hub's expiry releases it.
  channelReports.claim(cid, POLL_CLAIM);
  const chans = channelReports.get(cid);
  const result = eventPoll.buildPollResponse(cid, since, (c) => !chans || chans.has(c), helloSnapshot);
  const frames = result.frames.map((f) => `{"channel":${JSON.stringify(f.channel)},"data":${f.serialized}}`);
  // Serialized by event-poll.ts, beside the shape it serializes — see
  // serializePollResponse for why the wire keys are not written out here.
  const body = serializePollResponse(result, frames);
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(body);
}

/** `POST /api/events/subscribe`: a client reports the exact channels it renders. */
export async function reportSubscription(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readBodyOrEmpty(req, MAX_SUBSCRIBE_BODY_BYTES);
  const outcome = channelReports.report(body.cid, body.channels);
  if (!outcome.stored && outcome.error) {
    error(res, outcome.error, 400);
    return;
  }
  // Only a claimed report changes what anything is sent. An unclaimed one
  // waits for its stream or poll client, whose arrival announces itself.
  if (outcome.stored && outcome.claimed) subscriptionsChanged();
  json(res, { ok: outcome.stored });
}

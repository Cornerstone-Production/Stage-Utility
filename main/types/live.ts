// live.ts — Live integration DTOs.
//
// What each integration is reporting right now: PCO Live, ProPresenter, Smaart,
// OBS, REAPER, SenSource. Every one of these is a snapshot broadcast on the SSE
// stream, never persisted.

import type { ConnectionState } from "./integrations.js";
import type { ProSection, ProTimer } from "./views.js";

export interface PcoLiveDTO {
  mode: "item" | "preservice" | "none";
  /** Stable PCO item id of the current live item ("item" mode) — keys SPL recording. */
  currentItemId: string | null;
  /** Item title ("item") or service label ("preservice"). */
  label: string | null;
  /** PCO item_type of the live item ("song" | "header" | "media" | "item"), so
   *  recorders can tag what was playing without re-fetching the plan. */
  itemType?: string | null;
  /** Item's length in seconds ("item" mode): the plan's plus Live's length
   *  offset. 0 or below when an operator cut it in Live (the item is over); null
   *  only for an item with no length at all. */
  lengthSec: number | null;
  /** ISO timestamp the current item went live — countdown anchor ("item" mode). */
  liveStartAt: string | null;
  /** ISO timestamp to count down to — the service start ("preservice" mode). */
  targetAt: string | null;
  /** Server clock at send time (ISO) so the client can correct for skew. */
  serverNow: string;
  /** Current item title from the PCO PLAN order (authoritative), or null. */
  currentItemTitle: string | null;
  /** Next non-header item title from the PCO PLAN order, or null. */
  nextItemTitle: string | null;
  /** PCO "service" plan_time id for this occurrence (9am vs 11am) — keys SPL recording. */
  serviceTimeId: string | null;
  /** ISO start of the chosen service occurrence (also the preservice target). */
  serviceTimeStartsAt: string | null;
  /** Start time per plan item, so the automation engine's pure triggers can tell
   *  when an item is due without reaching for the PCO client. PCO puts no time on
   *  an Item, so each entry is either EXACT (a plan_time named after the item) or
   *  derived from summed item lengths — `exact` says which, and derived times
   *  drift once a service runs long. See automation-item-schedule.ts. */
  itemSchedule?: { title: string; dueAt: string; exact: boolean }[];
  /** True once the live controller has reached the plan's "SERVICE END" marker —
   *  the service is over (recording should finalize) even though an item is still
   *  "live". Only set when the plan has an explicit end header. */
  serviceEnded?: boolean;
  /** True while the current live item is ABOVE the plan's "SERVICE START" header —
   *  a pre-service item (doors, pre-roll). Position-based, so early/late starts
   *  don't misclassify it. Only set when the plan has a start header. */
  beforeServiceStart?: boolean;
  /** Every rehearsal + service time on the active plan, for time-relative triggers
   *  ("an hour before rehearsal"). Sourced from the already-cached plan times, so
   *  it costs no extra request, and carried in EVERY mode — a trigger that only
   *  worked while a service was live could never fire an hour beforehand. */
  planTimes?: PlanTimeDTO[];
}

/** A live reading and the plan it was read for. The plan is beside the reading,
 *  not in it: it is for the server to check the reading against the plan it
 *  follows now, and goes nowhere the reading goes. */
export interface PlanLive {
  serviceTypeId: string;
  planId: string;
  live: PcoLiveDTO;
}

/** The plan a live reading was read for: the stamp that travels with it. */
export type LiveReadFor = Pick<PlanLive, "serviceTypeId" | "planId">;

/** Whether `followed` (the plan a stage state follows) is the plan a reading was read for. A reading of any
 *  other plan is not this one's live state: not to show for it, file under it, or publish under it. */
export function isReadFor(
  readFor: LiveReadFor | { serviceTypeId: string | null; planId: string | null },
  followed: { serviceTypeId: string | null; planId: string | null },
): boolean {
  return readFor.serviceTypeId === followed.serviceTypeId && readFor.planId === followed.planId;
}

/** One published Companion signal.
 *
 *  `error` sits ALONGSIDE the value rather than replacing it: a failed evaluation
 *  records why without clearing a working route, because a scheduling mistake must
 *  not take talkback off mid-service. */
export interface SignalState {
  value: string;
  at: string;
  ruleId: string | null;
  error: string | null;
}

/** One of a plan's scheduled times, as the automation engine sees it. */
export interface PlanTimeDTO {
  id: string;
  name: string | null;
  /** PCO's `time_type`: "service" or "rehearsal" (others are filtered out). */
  timeType: string;
  startsAt: string;
}

/**
 * The published-snapshot version every StatusIntegration stamps on what it sends.
 *
 * `rev` lets a client drop a hydrate read older than a push it already applied:
 * channels send only on change, so a stale read would stick. Absent means the
 * old behaviour.
 */
export interface RevisionedStatus {
  /** Monotonic per integration, from 0. Comparable only within one channel and
   *  one server run — it resets when the process restarts. */
  rev?: number;
}

/** Live ProPresenter status (pushed on "propresenter:status"). */
export interface ProPresenterStatusDTO extends RevisionedStatus {
  connected: boolean;
  /** Active presentation name (the simple dashboard's "current item"). */
  currentItem: string | null;
  /** Next slide's text (the simple dashboard's "next item"). */
  nextItem: string | null;
  /** 1-based index of the current slide within the active presentation. */
  slideIndex: number | null;
  slideCount: number | null;
  slidesRemaining: number | null;
  // ── Stage-display extras ──
  /** Current/next slide text content. */
  currentSlideText: string | null;
  nextSlideText: string | null;
  /** Per-slide notes (often chords, e.g. "Gb"). */
  currentNotes: string | null;
  nextNotes: string | null;
  /** Section of the current slide, the next slide, and the next *different* section. */
  currentSection: ProSection | null;
  nextSection: ProSection | null;
  nextArrangementSection: ProSection | null;
  /**
   * The words on the first slide of `nextArrangementSection`: null when that is
   * not known (no next group, or no slide position), "" for a group with no words.
   */
  nextGroupText: string | null;
  /**
   * The named groups in the order the arrangement plays them, repeats included —
   * a chorus played three times is three entries. Empty when nothing is loaded.
   */
  playOrderGroups: ProSection[];
  /** Which entry of `playOrderGroups` the current slide is in; null when the slide
   *  position is not known. */
  playOrderGroupIndex: number | null;
  /** Current + next playlist (service) item names. */
  currentServiceItem: string | null;
  nextServiceItem: string | null;
  /** Running named timers (state ≠ "stopped"). */
  timers: ProTimer[];
  /** "<activeUuid>:<index>" — changes on slide change so the preview <img> refetches. */
  slidePreviewKey: string | null;
}

/** Metadata for one configured ProPresenter instance (id + display name). */
export interface PropInstanceMeta {
  id: string;
  name: string;
}

/** Live connection state for one instance, mirroring an integration card's badge
 *  (connected / connecting / error / disconnected) plus an optional detail message. */
export interface PropInstanceConn {
  state: ConnectionState;
  message: string | null;
}

/** All ProPresenter instances + their latest status, keyed by id. The primary
 *  instance is always present as id "default". Broadcast on "propresenter:instances". */
export interface PropInstancesDTO {
  list: PropInstanceMeta[];
  status: Record<string, ProPresenterStatusDTO>;
  /** Per-instance reachability, keyed by id — drives the settings status line. */
  conn: Record<string, PropInstanceConn>;
}

/** One Smaart SPL meter (a calibrated device/channel) and its latest values. */
export interface SplMeterDTO {
  deviceName: string;
  channelName: string;
  /** Latest metric values, keyed exactly as Smaart names them (e.g. "SPL A Slow"). */
  metrics: Record<string, number>;
  /** ISO timestamp of the latest reading, or null before any reading. */
  ts: string | null;
}

/** Live SPL state (pushed on "spl:metrics"). `meters` is keyed "device::channel". */
export interface SplMetricsDTO extends RevisionedStatus {
  connected: boolean;
  /** Negotiated Smaart API version ("3", "4", …) or null when offline. */
  apiVersion: string | null;
  meters: Record<string, SplMeterDTO>;
}

/** Live OBS Studio output state (pushed on "obs:status"). `connected` is the
 *  obs-websocket link; the rest reflect OBS's outputs. v1 surfaces recording for
 *  the layout object, but streaming/virtual-cam are carried for future objects. */
export interface ObsStatusDTO extends RevisionedStatus {
  connected: boolean;
  recording: boolean;
  recordPaused: boolean;
  streaming: boolean;
  virtualCam: boolean;
  /**
   * An ANCHOR, not a clock: OBS's `outputDuration` (milliseconds recorded) as it
   * stood at `recordSampledAt`. Null when not recording.
   *
   * Re-read on a record-state change and a slow keepalive; the display
   * interpolates (as `PvpLayerDTO.anchorElapsedSec`).
   *
   * `recordPaused` is the rate: a paused recording holds at the anchor rather
   * than creeping forward. Read both through
   * `main/services/obs-record-clock.ts` rather than by hand.
   */
  recordAnchorMs: number | null;
  /** ISO moment `recordAnchorMs` was read, stamped by this server — so a display
   *  reads it against the server's clock, the one every surface renders from
   *  (renderer/lib/server-clock.ts), rather than against its own. */
  recordSampledAt: string | null;
}

/** Live REAPER transport state (pushed on "reaper:status"). `connected` is the
 *  web-interface HTTP link; the rest reflect REAPER's transport. v1 surfaces
 *  recording for the layout object. */
export interface ReaperStatusDTO extends RevisionedStatus {
  connected: boolean;
  recording: boolean;
  recordPaused: boolean;
  playing: boolean;
  /** Transport position in seconds, or null when unknown. */
  positionSeconds: number | null;
  /** REAPER's position string (e.g. "0:02.123"), or null. */
  positionString: string | null;
}

/**
 * Live state of one streaming platform (pushed on "resi:status" / "youtube:status").
 *
 * `connected` is the link to the platform's API; `live` is whether it is
 * actually broadcasting. The two are separate for the same reason they are on
 * the recorders: "we cannot reach Resi" and "Resi is not streaming" are
 * different problems and only one of them is yours to fix mid-service.
 *
 * `startedAt` is null when a platform says it is live without saying since
 * when. Resi's encoder payload may not carry a start time at all, in which case
 * the service supplies the moment it FIRST observed the stream, persisted so a
 * restart mid-service does not reset the clock. A null here means the elapsed
 * time is genuinely unknown, and the surfaces show the state without a duration
 * rather than inventing 0:00.
 */
export interface StreamStatusDTO extends RevisionedStatus {
  connected: boolean;
  live: boolean;
  startedAt: string | null;
  /** What it is streaming — the encoder or broadcast name, for the sub-line.
   *  Why a platform is UNREACHABLE is not here: that is the integration's
   *  connection state, reported once on the Integrations page rather than
   *  twice in two shapes. */
  detail: string | null;
}

/**
 * YouTube's stream status: the shared shape, plus the two things only YouTube
 * knows (pushed on "youtube:status").
 *
 * A SEPARATE interface rather than two more nullable fields on StreamStatusDTO.
 * Resi publishes that same DTO and knows neither number, so the fields would be
 * permanently null there — a shape that says a platform could report a viewer
 * count when it cannot. Widening the shared one is also how a field ends up
 * unset on one of two producers and read on both.
 *
 * Both fields come out of a response the poll already makes, so neither costs a
 * request or a quota unit. See docs/integrations/youtube.md for what each auth
 * mode can actually see.
 */
export interface YouTubeStatusDTO extends StreamStatusDTO {
  /**
   * People watching right now, summed across whatever is live, or null.
   *
   * Null is "YouTube did not say", which is three different things and none of
   * them is zero: the owner has hidden the count, the broadcast is too new for
   * one, or this is the OAuth path — `liveBroadcasts.list` carries no viewer
   * figure, and fetching one would be a second request per poll.
   */
  viewers: number | null;
  /**
   * When the broadcast was scheduled to begin, or null.
   *
   * The point of it is the state nothing else here can describe: it is past
   * this time and `live` is false. On the API-key path an upcoming broadcast
   * sits in the channel's uploads with a scheduled time and no start, so the
   * app can say so before anyone notices. On the OAuth path this is the
   * scheduled time of a broadcast that IS live — enough to see a late start,
   * not enough to raise the alarm. Read it through `streamLateBySec` rather
   * than comparing by hand.
   */
  scheduledStartAt: string | null;
}

export interface PeopleZoneCount {
  id: string;
  name: string;
  attendance: number;
  occupancy: number;
}
/** One sampled point of building-total counts, for the trend sparkline. */
export interface PeopleHistoryPoint {
  /** ISO timestamp of the sample. */
  t: string;
  attendance: number;
  occupancy: number;
}
/** Live people counts from the SenSource Vea integration (pushed on
 *  "people:count"). Counts are polled (SenSource has no real-time endpoint) and
 *  computed from today's traffic: attendance = Σins, occupancy = Σins − Σouts
 *  (clamped ≥0). `zones` is the per-zone breakdown; `total` sums the selected
 *  zones. `null` numbers mean "no data yet". */
export interface PeopleCountDTO extends RevisionedStatus {
  connected: boolean;
  /** ISO timestamp of the last successful poll, or null. */
  updatedAt: string | null;
  total: {
    attendance: number | null;
    occupancy: number | null;
    /** Today's peak/lowest/mean occupancy (from the authoritative space endpoint;
     *  null when no space exists — building-wide only, not per-zone). */
    peak?: number | null;
    min?: number | null;
    avg?: number | null;
    /** Configured max capacity across the space(s) — for the % of capacity metric. */
    capacity?: number | null;
    /** True when peak/min/avg/capacity are the last good values carried forward
     *  because the day-aggregate request is failing, rather than this poll's.
     *  Absent means they are current (or, on a site with no space, absent). */
    dayAggregatesStale?: boolean;
    /**
     * Which product `occupancy` came from.
     *
     * Two SenSource products can answer it and they answer differently: Vea's is
     * derived from the day's ins and outs on the poll interval, SafeSpace's is a
     * live value read every few seconds. An operator looking at a number that
     * disagrees with a dashboard needs to know which one they are looking at.
     * Absent on a snapshot with no occupancy at all.
     */
    occupancySource?: "vea" | "safespace";
  };
  zones: PeopleZoneCount[];
  /** Rolling building-total samples (oldest→newest) for the people-graph object.
   *  In-memory only — resets when the server restarts. */
  history?: PeopleHistoryPoint[];
}

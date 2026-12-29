// What Resi says about its encoders and broadcasts, read without a connection.
//
// /encoders/status?wide=true supplies live state. Join /events on encoderId for names
// and start times: the status rows carry neither.

/** One encoder, as much of it as we rely on. */
export interface ResiEncoder {
  uuid: string;
  /** Not sent by /encoders/status; the name comes from the /events join. */
  name?: string | null;
  status?: string | null;
  videoInputSource?: unknown;
  /** "stop" while the encoder is not running. Contradicts a stale `status`. */
  operationalState?: string | null;
  lastUpdate?: string | null;
  /** Not observed either; a start time comes from the matching /events row (`startedAtFrom`). */
  startedAt?: string | null;
  startTime?: string | null;
}

/** One broadcast, from `GET /customers/{id}/events`. Readers pick by `startTime`, not row order. */
export interface ResiEvent {
  uuid?: string;
  /** The BROADCAST's name ("11:30a"), not the encoder's. */
  name?: string | null;
  encoderId?: string | null;
  encoderName?: string | null;
  scheduleId?: string | null;
  /** ISO. The real moment this broadcast began. */
  startTime?: string | null;
  /** ISO. Resi's own scheduled auto-stop for it. */
  stopAfter?: string | null;
  /** Its DASH manifest, with no scheme. Read only through manifestUrl(). */
  cloudUrl?: string | null;
  /** The same stream as an HLS playlist, written the same way. */
  hlsUrl?: string | null;
}

/**
 * How long past its scheduled stop an event row still describes a live encoder.
 * One encoder's windows never overlap, so "now is inside the window" matches;
 * erring short, since an unjustified start time is worse than none.
 */
const EVENT_OVERRUN_GRACE_MS = 15 * 60_000;

/** Encoder id -> name from the broadcast list (the status endpoint has no name). Newest row per encoder wins. */
export function encoderNamesFrom(events: readonly ResiEvent[]): Map<string, string> {
  const best = new Map<string, { name: string; start: number }>();
  for (const row of events) {
    const id = row.encoderId?.trim();
    const name = row.encoderName?.trim();
    if (!id || !name) continue;
    const parsed = Date.parse(row.startTime ?? "");
    const start = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
    const prev = best.get(id);
    if (!prev || start > prev.start) best.set(id, { name, start });
  }
  return new Map([...best].map(([id, v]) => [id, v.name]));
}

/** Is now inside this broadcast's window? Strict: it needs a passed start and an unpassed stop (plus grace). */
export function isRunning(row: ResiEvent, now: number): boolean {
  const stop = Date.parse(row.stopAfter ?? "");
  return Date.parse(row.startTime ?? "") <= now && now <= stop + EVENT_OVERRUN_GRACE_MS;
}

/**
 * The event row describing what this encoder is broadcasting right now, or null;
 * the caller falls back to the observed start.
 */
export function currentEventFor(
  events: readonly ResiEvent[],
  encoderId: string,
  now: number,
): ResiEvent | null {
  const start = (row: ResiEvent): number => Date.parse(row.startTime ?? "");
  return events.filter((row) => row.encoderId?.trim() === encoderId && isRunning(row, now)).sort((a, b) => start(b) - start(a))[0] ?? null;
}

/** What an encoder is broadcasting: the event it `named` itself, or by the clock when it named none. */
export function encoderEvent(events: readonly ResiEvent[], encoderId: string, named: string | null | undefined, now: number): ResiEvent | null {
  // One not on the list yet is a new broadcast: the encoder's last one is not it.
  return named ? (events.find((e) => e.uuid === named) ?? null) : currentEventFor(events, encoderId, now);
}

/** The one running broadcast of this name. A decoder reports only a name, so two of them is no answer. */
export function eventNamed(events: readonly ResiEvent[], name: string | null, now: number): ResiEvent | null {
  const running = events.filter((e) => name !== null && e.name?.trim() === name && isRunning(e, now));
  return running.length === 1 ? running[0]! : null;
}

/** How long an encoder record may go unrefreshed before it stops being evidence. */
const ENCODER_STALE_AFTER_MS = 10 * 60_000;

/**
 * Is this encoder streaming? `status === "started"` alone is not evidence: a
 * stopped encoder keeps its last `status` forever. Two independent
 * disqualifiers: `operationalState` saying "stop", and a stale `lastUpdate`.
 * `status` is compared case-insensitively (undocumented API).
 */
export function encoderIsLive(e: ResiEncoder, now: number = Date.now()): boolean {
  return claimsToRun(e) && !(silentFor(e, now) > ENCODER_STALE_AFTER_MS);
}

/** How long a silent encoder is news. Past it, one that was switched off without a stop reads as off air rather than as a fault all week. */
const SILENCE_IS_NEWS_MS = 12 * 60 * 60_000;

/** It still says it is running, and has stopped reporting. */
export function encoderIsSilent(e: ResiEncoder, now: number): boolean {
  const silent = silentFor(e, now);
  return claimsToRun(e) && silent > ENCODER_STALE_AFTER_MS && silent <= SILENCE_IS_NEWS_MS;
}

function claimsToRun(e: ResiEncoder): boolean {
  if ((e.status ?? "").trim().toLowerCase() !== "started") return false;
  // Only a stop-ish value disqualifies; an unknown word proves nothing either way.
  return !(e.operationalState ?? "").trim().toLowerCase().startsWith("stop");
}

/** NaN when it gives no time it last reported, which is evidence of nothing. */
function silentFor(e: ResiEncoder, now: number): number {
  return now - Date.parse(e.lastUpdate ?? "");
}

/**
 * A start time Resi itself reports for this encoder, if any: two payload fields
 * never seen sent, then the `startTime` of the /events row whose window contains
 * `now`. Unparseable is treated as absent.
 */
export function startedAtFrom(
  e: ResiEncoder,
  events: readonly ResiEvent[] = [],
  now: number = Date.now(),
): string | null {
  const reported = currentEventFor(events, e.uuid, now)?.startTime ?? null;
  for (const v of [e.startedAt, e.startTime, reported]) {
    if (typeof v !== "string" || !v) continue;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return null;
}

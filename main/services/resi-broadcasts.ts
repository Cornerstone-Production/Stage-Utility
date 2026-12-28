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

/**
 * The event row describing what this encoder is broadcasting right now, or null.
 * Strict: needs a passed start and an unpassed stop (plus grace); the caller
 * falls back to the observed start. Unconfirmed whether Resi adds a row mid-stream.
 */
export function currentEventFor(
  events: readonly ResiEvent[],
  encoderId: string,
  now: number,
): ResiEvent | null {
  let best: { row: ResiEvent; start: number } | null = null;
  for (const row of events) {
    if (row.encoderId?.trim() !== encoderId) continue;
    const start = Date.parse(row.startTime ?? "");
    if (!Number.isFinite(start) || start > now) continue;
    const stop = Date.parse(row.stopAfter ?? "");
    if (!Number.isFinite(stop) || now > stop + EVENT_OVERRUN_GRACE_MS) continue;
    if (!best || start > best.start) best = { row, start };
  }
  return best?.row ?? null;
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
  if ((e.status ?? "").trim().toLowerCase() !== "started") return false;

  // Only a stop-ish value disqualifies; an unknown word proves nothing either way.
  const op = (e.operationalState ?? "").trim().toLowerCase();
  if (op.startsWith("stop")) return false;

  const seen = Date.parse(e.lastUpdate ?? "");
  if (Number.isFinite(seen) && now - seen > ENCODER_STALE_AFTER_MS) return false;

  return true;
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

/** Pick the encoders this integration reports on; an empty selection means all of them. */
export function selectedEncoders(all: ResiEncoder[], wanted: readonly string[]): ResiEncoder[] {
  if (!wanted.length) return all;
  const want = new Set(wanted);
  return all.filter((e) => want.has(e.uuid));
}

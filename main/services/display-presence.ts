// display-presence.ts — which display outputs are connected, from kiosk
// heartbeats (and a "leaving" beacon). In-memory only; broadcast on change.

import { broadcast } from "./broadcaster.js";
import { clearedInterval } from "./timers.js";

// Must exceed the 60 s slow client heartbeat plus grace, or a quiet display flaps.
const TTL_MS = 90_000;
const SWEEP_MS = 30_000;

// Ids are LAN-supplied, so only known outputs are held; the sweep forgets silent ones.
const lastSeen = new Map<string, number>();
// When an output last reported before it left, so Home can say when it dropped. Bounded (DEPARTED_MAX) because ids are LAN-supplied.
const departed = new Map<string, number>();
const DEPARTED_MAX = 256;
// Heartbeats carry any id a LAN client sends; longer than this is not an output id.
const MAX_ID_LENGTH = 128;
// An output not heard from in this long is forgotten rather than kept for ever.
const FORGET_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

// Known output ids bound what is held and published. Null takes every id (tests).
let knownOutputs: (() => ReadonlySet<string>) | null = null;
export function setKnownOutputIds(fn: (() => ReadonlySet<string>) | null): void {
  knownOutputs = fn;
}
/** Whether `id` is an output that exists. */
function isKnown(known: ReadonlySet<string> | undefined, id: string): boolean {
  return !known || known.has(id);
}
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let lastSig = "";

// `rev` orders a hydrate GET against SSE deliveries; bumped only when the set changes.
let rev = 0;

function connectedNow(): string[] {
  const cutoff = Date.now() - TTL_MS;
  const known = knownOutputs?.();
  const out: string[] = [];
  for (const [id, t] of lastSeen) if (t >= cutoff && isKnown(known, id)) out.push(id);
  return out.sort();
}

/** Current snapshot, pushed when an SSE opens and served by GET /api/displays/presence. */
export function presenceSnapshot(): PresenceSnapshot {
  return { connected: connectedNow(), rev, lastSeen: lastSeenPairs() };
}

/** What `displays:presence` carries and GET /api/displays/presence answers. */
export interface PresenceSnapshot {
  connected: string[];
  rev: number;
  /** `[outputId, epochMs]` pairs (an array because ids come off the wire): the last time each output reported in. Exact for a disconnected output, as of the last broadcast for a connected one. */
  lastSeen: [string, number][];
}

function lastSeenPairs(): [string, number][] {
  const all = new Map(departed);
  for (const [id, t] of lastSeen) all.set(id, t);
  const known = knownOutputs?.();
  return [...all]
    .filter(([id]) => isKnown(known, id)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// Broadcast only when the connected set actually changes (change-driven, per the
// house SSE efficiency rule) — heartbeats themselves are silent.
function maybeBroadcast(): void {
  const conn = connectedNow();
  const sig = conn.join(",");
  if (sig === lastSig) return;
  lastSig = sig;
  rev += 1;
  broadcast("displays:presence", { connected: conn, rev, lastSeen: lastSeenPairs() } satisfies PresenceSnapshot);
}

/** One pass of the sweep: forget what has been silent for 30 days, then
 *  broadcast if the connected set moved. Exported for the test. */
export function sweepPresence(): void {
  const cutoff = Date.now() - FORGET_AFTER_MS;
  for (const m of [lastSeen, departed]) for (const [id, t] of m) if (t < cutoff) m.delete(id);
  maybeBroadcast();
  if (lastSeen.size === 0) {
    sweepTimer = clearedInterval(sweepTimer);
  }
}

function ensureSweep(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(sweepPresence, SWEEP_MS);
  // Don't hold the event loop open for the sweep alone.
  sweepTimer.unref?.();
}

/** Record a heartbeat from a display output. An id that is not an output is
 *  not held at all, so a made-up one cannot grow these maps, bump `rev` or
 *  broadcast; a page whose output is created later counts from its next beat. */
export function displayHeartbeat(outputId: string): void {
  if (outputId.length > MAX_ID_LENGTH || !isKnown(knownOutputs?.(), outputId)) return;
  lastSeen.set(outputId, Date.now());
  departed.delete(outputId);
  ensureSweep();
  maybeBroadcast();
}

/** A display is closing — drop it immediately so the dot goes offline at once. */
export function displayLeaving(outputId: string): void {
  if (outputId.length > MAX_ID_LENGTH) return;
  const at = lastSeen.get(outputId);
  if (at === undefined) return;
  lastSeen.delete(outputId);
  departed.set(outputId, at);
  if (departed.size > DEPARTED_MAX) {
    const oldest = departed.keys().next().value;
    if (oldest !== undefined) departed.delete(oldest);
  }
  maybeBroadcast();
}

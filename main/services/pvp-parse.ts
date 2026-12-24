
import { hasContent } from "../types/pvp.js";
import type { PvpLayerDTO, PvpLayerState, PvpStatusDTO } from "../types/pvp.js";
import { asRecord, num as finite, rec, strFilled as str } from "../types/json-read.js";

/** A finite number, or the fallback. Never NaN, never Infinity. */
const num = (v: unknown, fallback: number): number => finite(v) ?? fallback;

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

export function isWorkspaceResponse(json: unknown): boolean {
  return Array.isArray(rec(json).data);
}

export function parseWorkspace(json: unknown): PvpLayerDTO[] {
  const data = rec(json).data;
  if (!Array.isArray(data)) return [];

  const out: PvpLayerDTO[] = [];
  data.forEach((entry, index) => {
    const t = rec(rec(entry).transportState);
    const layer = rec(t.layer);
    const uuid = str(layer.uuid);
    // No uuid, no layer: it is the diff key and action address, and "" keys would collide.
    if (!uuid) return;

    const media = rec(t.playingMedia);
    // Presence of the playingMedia key means content, regardless of isPlaying or playingItem.
    const hasMedia = "playingMedia" in t;

    const playbackRate = num(t.playbackRate, 0);
    const elapsed = num(t.timeElapsed, 0);
    const remaining = num(t.timeRemaining, 0);
    // Tells "ended" from a still (both report timeRemaining 0); never stored on the DTO.
    const isPlaying = rec(t).isPlaying;

    // A paused clip and a still both have rate zero. Only the paused clip has time remaining.
    const timed = hasMedia && remaining > 0;
    // An ended clip still reports rate 1 with zero remaining and isPlaying false.
    const ended = hasMedia && remaining <= 0 && elapsed > 0 && isPlaying === false;
    let state: PvpLayerState;
    if (!hasMedia) state = "empty";
    else if (ended) state = "ended";
    else if (playbackRate > 0 || timed) state = "video";
    else state = "still";

    out.push({
      uuid,
      name: str(layer.name) ?? uuid,
      index,
      state,
      mediaName: hasMedia ? str(media.name) : null,
      mediaUuid: hasMedia ? str(media.uuid) : null,
      // Raw, even on an empty layer: the only field that confirms a trigger landed.
      lastCueName: str(rec(t.playingItem).name),
      lastCueUuid: str(rec(t.playingItem).uuid),
      // A separate request: withNextCues fills it in; null means "not looked up".
      nextCueName: null,
      // Filled by the service from a map kept across polls: one sample cannot know when media arrived.
      mediaSinceAt: null,
      hidden: layer.isHidden === true,
      muted: layer.isMuted === true,
      // Absent means fully opaque; defaulting to 0 would hide the layer.
      opacity: clamp01(num(layer.opacity, 1)),
      playbackRate,
      // Filled by the service from readings kept across polls: one sample cannot know the clock stopped.
      held: false,
      anchorElapsedSec: state === "empty" ? null : elapsed,
      // A still reports timeRemaining 0; keyed on that, not rate, so a paused clip keeps its bar.
      durationSec: timed ? elapsed + remaining : null,
    });
  });
  return out;
}

/** A layer's transport fields exactly as PVP sent them, for the line that says a clip is held. */
export interface RawTransport {
  isPlaying: unknown;
  playbackRate: unknown;
  timeElapsed: unknown;
  timeRemaining: unknown;
}

/** Each layer's raw transport fields, by layer uuid. Never read for state: parseWorkspace decides that. */
export function rawTransports(json: unknown): Map<string, RawTransport> {
  const out = new Map<string, RawTransport>();
  const data = rec(json).data;
  if (!Array.isArray(data)) return out;
  for (const entry of data) {
    const t = rec(rec(entry).transportState);
    const uuid = str(rec(t.layer).uuid);
    if (uuid) out.set(uuid, { isPlaying: t.isPlaying, playbackRate: t.playbackRate, timeElapsed: t.timeElapsed, timeRemaining: t.timeRemaining });
  }
  return out;
}

export function isPlaylistsResponse(json: unknown): boolean {
  return asRecord(rec(json).playlist) !== null;
}

/** Map the last playlist entry to null so an absent key means a cache miss. */
export function cueSuccessors(json: unknown): Map<string, string | null> {
  const out = new Map<string, string | null>();

  const walk = (node: unknown): void => {
    const n = rec(node);
    const items = Array.isArray(n.items) ? n.items : [];
    items.forEach((item, i) => {
      const uuid = str(rec(item).uuid);
      if (!uuid || out.has(uuid)) return;
      out.set(uuid, i + 1 < items.length ? str(rec(items[i + 1]).name) : null);
    });
    const children = Array.isArray(n.children) ? n.children : [];
    for (const child of children) walk(child);
  };

  walk(rec(json).playlist);
  return out;
}

export function withNextCues(
  layers: readonly PvpLayerDTO[],
  successors: ReadonlyMap<string, string | null>,
): PvpLayerDTO[] {
  return layers.map((l) => {
    const next = l.lastCueUuid ? successors.get(l.lastCueUuid) ?? null : null;
    return l.nextCueName === next ? l : { ...l, nextCueName: next };
  });
}

export function hasUnknownCue(
  layers: readonly PvpLayerDTO[],
  successors: ReadonlyMap<string, string | null>,
): boolean {
  return layers.some((l) => hasContent(l) && l.lastCueUuid !== null && !successors.has(l.lastCueUuid));
}

/** Omit time-varying fields so broadcasts remain change-driven. */
export function layerSignature(layers: readonly PvpLayerDTO[]): string {
  return JSON.stringify(
    layers.map((l) => [
      l.uuid, l.name, l.index, l.state, l.mediaUuid, l.lastCueName, l.lastCueUuid, l.nextCueName,
      l.hidden, l.muted, l.opacity, l.playbackRate,
      // So a hold and its release each reach displays at once: a clip resuming
      // from where it held drifts under a second a read, and would otherwise
      // wait for the keepalive with its countdown frozen.
      l.held,
    ]),
  );
}

/** What the service remembers about a layer's current media, to answer "how long has this been up". */
export interface MediaSinceEntry {
  /** `mediaUuid`, falling back to `mediaName` when PVP omits it; notices a cue change on a stable layer. */
  mediaKey: string;
  /** When this key was first seen, in service-clock ms. */
  sinceMs: number;
}

/** The media key a layer's presence map is keyed on, or null for an empty layer: `mediaUuid` (names can collide across playlists), else `mediaName`. */
function mediaKeyFor(l: PvpLayerDTO): string | null {
  return hasContent(l) ? (l.mediaUuid ?? l.mediaName ?? "") : null;
}

export function updateMediaSince(
  layers: readonly PvpLayerDTO[],
  prev: ReadonlyMap<string, MediaSinceEntry>,
  nowMs: number,
): Map<string, MediaSinceEntry> {
  const out = new Map<string, MediaSinceEntry>();
  for (const l of layers) {
    const key = mediaKeyFor(l);
    if (key === null) continue;
    const existing = prev.get(l.uuid);
    out.set(l.uuid, existing && existing.mediaKey === key ? existing : { mediaKey: key, sinceMs: nowMs });
  }
  return out;
}

/** The same layers each carrying `mediaSinceAt`: a new array only where a value changed, so the previous snapshot is never mutated. */
export function withMediaSinceAt(
  layers: readonly PvpLayerDTO[],
  since: ReadonlyMap<string, MediaSinceEntry>,
): PvpLayerDTO[] {
  return layers.map((l) => {
    const entry = since.get(l.uuid);
    const iso = entry ? new Date(entry.sinceMs).toISOString() : null;
    return l.mediaSinceAt === iso ? l : { ...l, mediaSinceAt: iso };
  });
}

/** A running clip's elapsed reading, and since when it has read the same. */
export interface FrozenEntry {
  mediaKey: string;
  elapsedSec: number;
  /** When this elapsed value was first read, in service-clock ms. */
  sinceMs: number;
  /** How many reads in a row have returned it. */
  reads: number;
}

/**
 * Every running clip's elapsed reading carried across reads: the same media
 * reading the same elapsed keeps its entry and counts the read, anything else
 * starts a new one. Only a clip PVP reports at a rate above 0 has one.
 */
export function updateFrozen(
  layers: readonly PvpLayerDTO[],
  prev: ReadonlyMap<string, FrozenEntry>,
  nowMs: number,
): Map<string, FrozenEntry> {
  const out = new Map<string, FrozenEntry>();
  for (const l of layers) {
    const key = mediaKeyFor(l);
    if (key === null || l.state !== "video" || !(l.playbackRate > 0) || l.anchorElapsedSec == null) continue;
    const e = prev.get(l.uuid);
    out.set(
      l.uuid,
      e && e.mediaKey === key && e.elapsedSec === l.anchorElapsedSec
        ? { ...e, reads: e.reads + 1 }
        : { mediaKey: key, elapsedSec: l.anchorElapsedSec, sinceMs: nowMs, reads: 1 },
    );
  }
  return out;
}

/**
 * The layers with `held` set on each running clip whose elapsed time has read
 * the same for `holdAfterMs`. Measured from the first read of that value rather
 * than read to read, so a PVP whose clock moves in steps of a few seconds (an
 * elapsed that changes every 2 or 3 s, polled every second) never holds: each
 * step starts the span again.
 */
export function withHeld(
  layers: readonly PvpLayerDTO[],
  frozen: ReadonlyMap<string, FrozenEntry>,
  nowMs: number,
  holdAfterMs: number,
): PvpLayerDTO[] {
  return layers.map((l) => {
    const e = frozen.get(l.uuid);
    const held = e !== undefined && nowMs - e.sinceMs >= holdAfterMs;
    return l.held === held ? l : { ...l, held };
  });
}

export function anchorDriftSec(
  prevElapsedSec: number | null,
  prevAtMs: number,
  nextElapsedSec: number | null,
  nextAtMs: number,
  playbackRate: number,
): number {
  if (prevElapsedSec == null || nextElapsedSec == null) return 0;
  const dtSec = (nextAtMs - prevAtMs) / 1000;
  if (!Number.isFinite(dtSec) || dtSec < 0) return 0;
  const predicted = prevElapsedSec + playbackRate * dtSec;
  const drift = Math.abs(nextElapsedSec - predicted);
  return Number.isFinite(drift) ? drift : 0;
}

/** Check drift because looping clips can depart from their predicted progress. */
export function driftedLayers(
  prev: PvpStatusDTO,
  next: PvpStatusDTO,
  toleranceSec: number,
): string[] {
  const prevAtMs = Date.parse(prev.sampledAt ?? "");
  const nextAtMs = Date.parse(next.sampledAt ?? "");
  // No usable timestamps, no prediction, and never a frame every poll.
  if (!Number.isFinite(prevAtMs) || !Number.isFinite(nextAtMs)) return [];

  const before = new Map(prev.layers.map((l) => [l.uuid, l]));
  const out: string[] = [];
  for (const l of next.layers) {
    const b = before.get(l.uuid);
    if (!b || b.state !== "video") continue;
    if (anchorDriftSec(b.anchorElapsedSec, prevAtMs, l.anchorElapsedSec, nextAtMs, b.playbackRate) > toleranceSec) {
      out.push(l.uuid);
    }
  }
  return out;
}


import { hasContent } from "../types/pvp.js";
import type { PvpLayerDTO, PvpLayerState, PvpStatusDTO } from "../types/pvp.js";
import { isRecord } from "../types/is-record.js";

const rec = (v: unknown): Record<string, unknown> =>
  isRecord(v) ? v : {};

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** A finite number, or the fallback. Never NaN, never Infinity. */
const num = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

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
    // No uuid, no layer. It is the diff key for every trigger and the address for
    // every action; two layers keyed on "" would collide and read as one.
    if (!uuid) return;

    const media = rec(t.playingMedia);
    // Presence of the playingMedia key means content, regardless of isPlaying or playingItem.
    const hasMedia = "playingMedia" in t;

    const playbackRate = num(t.playbackRate, 0);
    const elapsed = num(t.timeElapsed, 0);
    const remaining = num(t.timeRemaining, 0);
    // Used ONLY to tell "ended" from a still — both report timeRemaining 0, and
    // a still reports this true while an ended clip reports it false. Never
    // stored on the DTO: the doc at the top of pvp.ts explains why a field named
    // the opposite of what it means is not one to carry further.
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
      // Raw, including on an empty layer where it is stale by definition. It is
      // the only field that can confirm a trigger action landed; PvpLayerRow is
      // the single place that decides whether to draw it.
      lastCueName: str(rec(t.playingItem).name),
      lastCueUuid: str(rec(t.playingItem).uuid),
      // The playlist tree is a SEPARATE request, so this parser cannot know it.
      // withNextCues fills it in once the service has a cached tree; null here
      // means "not looked up", which renders identically to "unknown".
      nextCueName: null,
      // Filled by the SERVICE from a map it keeps across polls — this parser
      // sees one sample and has no way to know when the media arrived.
      // withMediaSinceAt fills it in once the service has stamped a layer.
      mediaSinceAt: null,
      hidden: layer.isHidden === true,
      muted: layer.isMuted === true,
      // Absent means fully opaque. Defaulting to 0 would render every layer of a
      // build that omits the field invisible.
      opacity: clamp01(num(layer.opacity, 1)),
      playbackRate,
      anchorElapsedSec: state === "empty" ? null : elapsed,
      // A still reports timeRemaining 0, so its "duration" would be a meaningless
      // echo of its elapsed. Keyed on the remaining time rather than on the rate,
      // so a PAUSED clip keeps its bar instead of losing it the moment it stops.
      durationSec: timed ? elapsed + remaining : null,
    });
  });
  return out;
}

export function isPlaylistsResponse(json: unknown): boolean {
  return isRecord(rec(json).playlist);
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
    ]),
  );
}

/** What the service remembers about a layer's current media, to answer "how
 *  long has this been up" without re-deriving it from scratch every poll. */
export interface MediaSinceEntry {
  /** `mediaUuid`, falling back to `mediaName` when PVP omits the uuid. Never the
   *  layer alone: the whole point is to notice a CUE CHANGE on a stable layer. */
  mediaKey: string;
  /** When this key was first seen, in service-clock ms. */
  sinceMs: number;
}

/**
 * The media key a layer's PRESENCE map is keyed on, or null for an empty layer.
 *
 * `mediaUuid` first, because two cues in different playlists can share a file
 * name (see the DTO's own doc on `mediaUuid`); `mediaName` only when PVP has
 * given no uuid at all, so the layer still gets a key rather than being treated
 * as unchanging forever.
 */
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

/**
 * The same layers, each carrying its `mediaSinceAt`.
 *
 * Same shape as `withNextCues` and for the same reason: a new array only where
 * the value actually changed, so `emitFresh`'s previous snapshot (which
 * `emitIfChanged` compares against) is never mutated in place.
 */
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
  // No usable pair of timestamps, no prediction — and never a frame every poll.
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

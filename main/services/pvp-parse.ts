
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
      anchorElapsedSec: state === "empty" ? null : elapsed,
      // A still reports timeRemaining 0; keyed on that, not rate, so a paused clip keeps its bar.
      durationSec: timed ? elapsed + remaining : null,
    });
  });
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

/**
 * The layers with every clip that has stopped advancing published at rate 0.
 *
 * PVP can report a clip as running (rate 1) while its elapsed time stands still:
 * a clip holding on its last frame was the case found. Published as reported,
 * every display counts it down between frames and every poll "drifts" a second
 * from the prediction, so the server re-anchors and broadcasts each poll and the
 * countdown flips between two values. At rate 0 it holds where PVP says it is,
 * which is right whether the clip is held or paused, and predicts no drift.
 *
 * Judged on the same media reading the same elapsed time twice, at least
 * `minSpanMs` apart: command()'s verify reads come 150 ms apart, closer than
 * PVP's own clock can be trusted to move. A clip already held stays held across
 * a closer read. `prev` is the last read's published snapshot.
 */
export function withHeldClips(
  prev: PvpStatusDTO,
  layers: readonly PvpLayerDTO[],
  atMs: number,
  minSpanMs: number,
): PvpLayerDTO[] {
  const spanMs = atMs - Date.parse(prev.sampledAt ?? "");
  const before = new Map(prev.layers.map((l) => [l.uuid, l]));
  return layers.map((l) => {
    if (l.state !== "video" || !(l.playbackRate > 0)) return l;
    const b = before.get(l.uuid);
    if (
      !b || b.state !== "video" || b.mediaUuid !== l.mediaUuid || b.mediaName !== l.mediaName ||
      b.anchorElapsedSec !== l.anchorElapsedSec
    ) {
      return l;
    }
    const wasHeld = b.playbackRate === 0;
    return wasHeld || spanMs >= minSpanMs ? { ...l, playbackRate: 0 } : l;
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

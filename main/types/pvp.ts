
import type { RevisionedStatus } from "./live.js";

/** Only absence of playingMedia means empty, regardless of isPlaying or lastCueName. */
export type PvpLayerState = "empty" | "still" | "video" | "ended";

export interface PvpLayerDTO {
  /** Layer uuid is the key because operators can reorder indexes. */
  uuid: string;
  name: string;
  index: number;
  state: PvpLayerState;
  mediaName: string | null;
  /** Media changes are keyed by mediaUuid because names can collide. */
  mediaUuid: string | null;
  lastCueName: string | null;
  lastCueUuid: string | null;
  /** The service fills the playlist successor, which can differ from the next cue played. */
  nextCueName: string | null;
  /** mediaSinceAt resets whenever the media changes. */
  mediaSinceAt: string | null;
  hidden: boolean;
  muted: boolean;
  opacity: number;
  playbackRate: number;
  /** anchorElapsedSec is excluded from the change signature. */
  anchorElapsedSec: number | null;
  durationSec: number | null;
}

export interface PvpStatusDTO extends RevisionedStatus {
  connected: boolean;
  layers: PvpLayerDTO[];
  sampledAt: string | null;
  /** Image duration is a setting because PVP does not report it. */
  imageDurationSec: number | null;
}

/** How often a layer's time is read while something is watching. */
export const PVP_READ_MS = 1000;

/** Each playing clip's time left, once a read. Only while a page names it, never
 *  in the connect-time snapshot: a time is news only as it arrives. */
export const PVP_TIME_CHANNEL = "pvp:time";

export interface PvpTimeDTO {
  layers: { uuid: string; remainingSec: number }[];
}

export const PVP_OFFLINE: PvpStatusDTO = { connected: false, layers: [], sampledAt: null, imageDurationSec: null };

export const hasContent = (l: PvpLayerDTO): boolean => l.state !== "empty";

/** What makes two layer names the same name: trimmed, case-insensitive. */
export const pvpLayerKey = (name: string): string => name.trim().toLowerCase();

export type PvpLayerMatch<L> =
  | { kind: "found"; layer: L }
  | { kind: "missing" }
  | { kind: "duplicate"; layers: L[] };

/** A duplicate name is ambiguous and never resolves to the first hit. */
export function findPvpLayer<L extends { name?: string | null }>(layers: readonly L[], name: string): PvpLayerMatch<L> {
  const want = pvpLayerKey(name);
  const hits = want ? layers.filter((l) => pvpLayerKey(l.name ?? "") === want) : [];
  if (hits.length === 1) return { kind: "found", layer: hits[0] };
  return hits.length === 0 ? { kind: "missing" } : { kind: "duplicate", layers: hits };
}

/** Each layer name once, as the first layer of that name writes it. */
export function uniquePvpLayerNames(layers: readonly { name: string }[]): string[] {
  const seen = new Set<string>();
  return layers.flatMap((l) => {
    const key = pvpLayerKey(l.name);
    if (seen.has(key)) return [];
    seen.add(key);
    return [l.name];
  });
}

/** Every layer name PVP reports more than once, as the operator wrote the first of each. */
export function duplicatedPvpLayerNames(layers: readonly { name: string }[]): string[] {
  const seen = new Map<string, { name: string; count: number }>();
  for (const l of layers) {
    const key = pvpLayerKey(l.name);
    const got = seen.get(key);
    if (got) got.count += 1;
    else seen.set(key, { name: l.name.trim(), count: 1 });
  }
  return [...seen.values()].filter((v) => v.count > 1).map((v) => v.name);
}

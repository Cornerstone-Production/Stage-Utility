// history-item-runs.ts — one run of a plan item in a service's record: whether an item going live
// carries on its last run or starts another, what length it is given, and how long it ran.
//
// No imports beyond types: the recorders write by these rules, and the Service pacing figure
// (renderer/main/service-pacing.ts) applies them in the page before the recorder's answer arrives.

import type { PcoLiveDTO } from "../types/stage.js";

/** Ticks closer than this belong to one service when the gap is the only evidence. See shouldHoldThroughServiceTimeChange for back-to-back occurrences. */
export const SERVICE_GAP_MS = 10 * 60_000;

/** One entry in a record's per-item list, as the lookups below need to see it. */
export interface RecordedItem {
  itemId: string;
  endedAt: string | null;
}

/**
 * The LAST entry for `itemId`, or undefined.
 *
 * A plan item can legitimately appear more than once in a record — a song
 * reprised, or a second service's pre-service item landing in the record before
 * the occurrence split catches up. Entries are pushed in the order they went
 * live, so the last match is the current run; `items.find` returns the FIRST,
 * which is how a re-run rewrote a run that had already finished hours earlier.
 */
export function lastItemEntry<T extends RecordedItem>(items: T[], itemId: string): T | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) if (items[i]!.itemId === itemId) return items[i];
  return undefined;
}

/** Reopen an open run or one closed less than SERVICE_GAP_MS before the PCO airing began. Using PCO's clock preserves a continuous airing across a restart. */
export function isStepBackTo(entry: RecordedItem, goingLiveAtMs: number): boolean {
  if (!entry.endedAt) return true;
  const endedMs = Date.parse(entry.endedAt);
  if (!Number.isFinite(endedMs) || !Number.isFinite(goingLiveAtMs)) return true; // no clock to judge by
  return goingLiveAtMs - endedMs < SERVICE_GAP_MS;
}

/** Use PCO's live start for both recorders, falling back to now when PCO has no readable stamp. A page passes its reading's own time. */
export function itemLiveSinceMs(live: { liveStartAt: string | null }, nowMs: number = Date.now()): number {
  const parsed = live.liveStartAt ? Date.parse(live.liveStartAt) : NaN;
  return Number.isFinite(parsed) ? parsed : nowMs;
}

/** The live item's planned length in seconds, or null when the plan gives none. */
export function plannedLengthSec(live: PcoLiveDTO): number | null {
  return typeof live.lengthSec === "number" && live.lengthSec > 0 ? live.lengthSec : null;
}

/**
 * How long a run lasted, in whole seconds and never negative (Planning Center's
 * live_start_at can sit a moment ahead of this host's clock), or null when it
 * has no end or a stamp cannot be read. The one length rule: the recorders'
 * close, a rebuild, a window edit and an item-time correction all use it.
 */
export function runLengthSec(startedAt: string, endedAt: string | null): number | null {
  if (endedAt == null) return null;
  const s = Date.parse(startedAt);
  const e = Date.parse(endedAt);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.max(0, Math.round((e - s) / 1000));
}

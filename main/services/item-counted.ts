// item-counted.ts — whether a recorded item counts toward the service timers.
//
// The History page sums the counted items, and a History merge says on its log
// which counted setting it did not keep, so both read one rule: an operator's
// setting wins, and an item left unset follows the auto default, which leaves
// buffer and pre-service items out.

import type { ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";

/** Trailing "Stream Buffer"-type padding items — post-service, often left running
 *  long, so they're excluded from all timing math (kept visible but not counted). */
export function isBufferItem(title: string | null | undefined): boolean {
  return (title ?? "").toUpperCase().includes("BUFFER");
}

/** Pre-service items (Doors, Pre-roll, …). Prefers the recorder's position-based
 *  flag (above the SERVICE START header — robust to early/late/storm-delayed starts);
 *  falls back to "went live before the scheduled time" for records made before it. */
export function isPreServiceItem(it: ServiceTimelineItem, rec: ServiceTimeline): boolean {
  if (typeof it.preService === "boolean") return it.preService;
  if (!rec.serviceTimeStartsAt || !it.startedAt) return false;
  const s = Date.parse(it.startedAt);
  const svc = Date.parse(rec.serviceTimeStartsAt);
  return Number.isFinite(s) && Number.isFinite(svc) && s < svc;
}

/** Whether an item counts toward the service timers. A per-item user override (the
 *  checkbox) wins; otherwise the auto default excludes buffer + pre-service items. */
export function isCountedItem(it: ServiceTimelineItem, rec: ServiceTimeline): boolean {
  if (typeof it.counted === "boolean") return it.counted;
  return !isBufferItem(it.title) && !isPreServiceItem(it, rec);
}


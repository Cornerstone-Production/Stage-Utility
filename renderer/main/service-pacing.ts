// service-pacing.ts — the Service pacing widget's drift math, extracted so
// History can share it and so an operator's pacing reset (pacingResetAt) has one
// implementation instead of a second copy drifting in from the widget.
//
// `ServiceTimeline` is ambient — see renderer/types.d.ts.

import { serviceRunning } from "../../main/services/live-service-gate.js";
import { projectedEndShiftSec } from "../../main/services/projected-end-shift.js";

/**
 * The timeline's items as they stand at this Live reading.
 *
 * An item change reaches a page as two messages, Live's reading and then the
 * timeline the recorder wrote from it, and a slow disk widens the gap. When
 * Live has moved off the item the timeline still has open, this makes the
 * change service-timeline-recorder.ts is about to: that item ends, and the one
 * on air opens, or reopens after a step back. The timeline's own answer
 * replaces it when it lands.
 *
 * A reading from before the timeline's last change is the older of the two (the
 * messages can land in either order), and changes nothing.
 */
function itemsAt(items: ServiceTimelineItem[], live: PcoLiveDTO | null | undefined): ServiceTimelineItem[] {
  const open = items.find((it) => it.endedAt == null);
  if (!live || !open || (serviceRunning(live) && live.currentItemId === open.itemId)) return items;
  const changedMs = Math.max(...items.map((it) => Date.parse(it.endedAt ?? it.startedAt)));
  if (!(Date.parse(live.serverNow) > changedMs)) return items;

  const actualDurationSec = Math.max(0, (Date.parse(live.liveStartAt ?? live.serverNow) - Date.parse(open.startedAt)) / 1000);
  const closed = items.map((it) => (it === open ? { ...it, endedAt: live.serverNow, actualDurationSec } : it));
  if (!serviceRunning(live) || !live.currentItemId) return closed;

  const onAir = { endedAt: null, actualDurationSec: null };
  const back = closed.map((it) => it.itemId).lastIndexOf(live.currentItemId);
  if (back >= 0) return closed.map((it, i) => (i === back ? { ...it, ...onAir } : it));
  return [
    ...closed,
    {
      ...onAir,
      itemId: live.currentItemId,
      title: live.label ?? "",
      sequence: closed.length,
      plannedLengthSec: live.lengthSec != null && live.lengthSec > 0 ? live.lengthSec : null,
      startedAt: live.liveStartAt ?? live.serverNow,
      preService: live.beforeServiceStart === true,
    },
  ];
}

/**
 * Live cumulative drift: how far ahead/behind the whole schedule is right NOW.
 *
 * actualElapsed (wall-clock since the counted baseline) minus the planned
 * position (sum of planned lengths of finished counted items + the live item's
 * elapsed, capped at its planned length). Result carries slippage forward from
 * earlier items and only grows "behind" once the current item runs past its
 * plan. Negative = ahead, positive = behind. `null` when there is no honest
 * answer (no recording, or no live item to anchor the baseline).
 *
 * `pcoLive` carries a live edit: Planning Center Live's length for the item on
 * air (its plan length plus the operator's length offset). A cut or extension
 * moves the figure at once — projected drift — rather than only once the item
 * runs past its new end. The planned length stays the one recorded at go-live,
 * so a completed item is judged actual - planned like any other. Not applied to
 * an item that was live through a pacing reset: the reset re-budgets it from the
 * reset instant, and an edit measured from the item's own start would undo that.
 * A reading newer than the timeline is brought into it first: see itemsAt.
 * Without `pcoLive`, the math is the recorded timeline's alone.
 *
 * Reproduces the widget's original math exactly when `tl.pacingResetAt` is
 * null (see service-pacing.test.ts's byte-identical fixture) — this file only
 * adds the reset rule on top of it:
 *
 *   - an item that started before the reset does not count toward pacing, same
 *     as if it were excluded by the counted filter
 *   - an item still LIVE at reset time is kept (that is the point of
 *     resetting mid-item), but its elapsed is measured from the reset instant
 *     rather than its own start
 *   - the baseline start moves forward to the reset instant when the first
 *     remaining item began before it
 */
export function servicePacing(
  tl: ServiceTimeline | null,
  serverNowMs: number,
  pcoLive?: PcoLiveDTO | null,
): { deltaSec: number | null } {
  if (!tl) return { deltaSec: null };

  const resetMs = tl.pacingResetAt ? Date.parse(tl.pacingResetAt) : NaN;
  const hasReset = Number.isFinite(resetMs);

  // Counted items only — exclude pre-service/buffer padding (a per-item
  // override wins, else default to not-pre-service), mirroring History.
  const items = itemsAt(tl.items, pcoLive).filter((it) => (typeof it.counted === "boolean" ? it.counted : !(it.preService ?? false)));

  // The reset rule: an item that had already ENDED before the reset no longer
  // counts. The currently live item is never dropped this way — only its
  // elapsed start is clamped forward, below — because resetting mid-item is
  // exactly how an operator stops a long-running item from dragging pacing.
  const scoped = hasReset ? items.filter((it) => it.endedAt == null || Date.parse(it.startedAt) >= resetMs) : items;

  const firstStartMs = scoped[0]?.startedAt ? Date.parse(scoped[0].startedAt) : NaN;
  const startMs = Number.isFinite(firstStartMs) ? (hasReset ? Math.max(firstStartMs, resetMs) : firstStartMs) : NaN;

  let plannedElapsed = 0;
  let live: { itemId: string; startedAt: string; plannedLengthSec: number | null } | null = null;
  for (const it of scoped) {
    // Finished items add their planned length; an item PCO gave no planned
    // time falls back to its actual so it reads neutral (not "behind").
    if (it.endedAt != null) plannedElapsed += it.plannedLengthSec ?? it.actualDurationSec ?? 0;
    else if (it.startedAt) live = it;
  }

  if (!live || !Number.isFinite(startMs)) return { deltaSec: null };

  const liveStartMs = Date.parse(live.startedAt);
  const liveBaselineMs = hasReset ? Math.max(liveStartMs, resetMs) : liveStartMs;
  const liveElapsed = Math.max(0, (serverNowMs - liveBaselineMs) / 1000);
  const livePlanned = live.plannedLengthSec ?? liveElapsed;
  plannedElapsed += Math.min(liveElapsed, livePlanned);
  if (
    liveBaselineMs === liveStartMs &&
    live.plannedLengthSec != null &&
    pcoLive?.lengthSec != null &&
    pcoLive.currentItemId === live.itemId
  ) {
    plannedElapsed -= projectedEndShiftSec(liveElapsed, livePlanned, pcoLive.lengthSec);
  }

  return { deltaSec: (serverNowMs - startMs) / 1000 - plannedElapsed };
}

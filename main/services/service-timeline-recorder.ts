// service-timeline-recorder.ts — Records the ACTUAL service rundown timing across
// a live service: when each plan item really went live and how long it ran, vs its
// planned length. Driven from the live-poller (the single server-side writer), so
// it never double-counts across kiosks. Unlike the SPL recorder this needs no audio
// meter — it captures timing from PCO Live alone, so it runs for every service.
//
// On each live tick it detects item transitions: the outgoing item is finalized
// (endedAt + actualDurationSec) and the incoming item opened (plannedLengthSec +
// startedAt from PCO live_start_at).
//
// The record lifecycle — which occurrence is open, when to start or close one, the
// debounced write, forget() — lives in ServiceRecorder, and the per-item tick it
// shares with the SPL recorder in ItemRecorder. Only the item timing below is
// specific to this one.

import type { ServiceTimeline, ServiceTimelineItem } from "../types/stage.js";
import { ITEM_END, ITEM_END_ESTIMATE } from "./archive/rebuild.js";
import { sampleArchive } from "./archive/sample-archive.js";
import { broadcastTimeline } from "./history-item-times.js";
import type { InterruptedEnd } from "./interrupted-item.js";
import { serviceTimelineStore } from "./service-timeline-store.js";
import { scrub } from "./scrub.js";
import {
  ItemRecorder,
  SERVICE_GAP_MS,
  closeTimelineItems,
  isStepBackTo,
  itemLiveSinceMs,
  lastItemEntry,
  liveItemTitle,
  plannedLengthSec,
  type LiveItemTick,
  type NewRecordContext,
  type RecorderStore,
} from "./service-recorder.js";

/** A span such as "2d 3h" or "3h 12m" for the carry-over log line. */
function fmtCarryoverDuration(ms: number): string {
  const totalMin = Math.round(ms / 60_000);
  const days = Math.floor(totalMin / (24 * 60));
  if (days >= 1) return `${days}d ${Math.floor((totalMin % (24 * 60)) / 60)}h`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return hours >= 1 ? `${hours}h ${mins}m` : `${mins}m`;
}

class ServiceTimelineRecorder extends ItemRecorder<ServiceTimeline> {
  protected readonly label = "service-timeline-recorder";
  protected readonly store: RecorderStore<ServiceTimeline> = serviceTimelineStore;
  protected readonly persistDebounceMs = 4000;

  protected createRecord(ctx: NewRecordContext): ServiceTimeline {
    return { ...ctx, endedAt: null, items: [] };
  }

  protected override publishClosed(record: ServiceTimeline): void {
    broadcastTimeline(record);
  }

  protected closeItems(items: ServiceTimelineItem[], endIso: string): void {
    closeTimelineItems(items, endIso);
  }

  protected recordTick(live: LiveItemTick, record: ServiceTimeline): void {
    if (!this.advanceItem(live)) return; // closes the OUTGOING item
    this.openItem(live, record); // create/reopen the now-current item
    broadcastTimeline(record);
    this.schedulePersist();
  }

  /** Raw rows are written as things change, so none says this item ended: without one, a
   *  rebuild would run it on to the first tick after the restart. */
  protected override onInterruptedEnd(run: ServiceTimelineItem, end: InterruptedEnd, record: ServiceTimeline): void {
    sampleArchive.recordEvent(
      record,
      "pco",
      end.estimated ? ITEM_END_ESTIMATE : ITEM_END,
      run.title,
      { itemId: run.itemId, plannedLengthSec: null, preService: null },
      end.iso,
    );
  }

  /** Records already told about an unreadable start time: one line each, not one per item. */
  private readonly toldUnreadableStart = new WeakSet<ServiceTimeline>();

  private noteUnreadableStart(record: ServiceTimeline, item: string, value: string): void {
    if (this.toldUnreadableStart.has(record)) return;
    this.toldUnreadableStart.add(record);
    console.warn(
      `[service-timeline] the start time Planning Center sent for "${scrub(item)}" could not be read ("${scrub(value)}"); ` +
        `recording when it went live here instead, and so for any other item of this service that does the same`,
    );
  }

  /** Open (or reopen) the current item — snapshot planned length + actual start. */
  private openItem(live: LiveItemTick, record: ServiceTimeline): void {
    const id = live.currentItemId;
    const title = liveItemTitle(live);
    const planned = plannedLengthSec(live);
    const liveStartMs = live.liveStartAt ? Date.parse(live.liveStartAt) : NaN;
    const goingLiveAtMs = itemLiveSinceMs(live);
    const item = lastItemEntry(record.items, id);
    if (item && isStepBackTo(item, goingLiveAtMs)) {
      // Operator stepped back to an earlier item — reopen it.
      if (title) item.title = title;
      if (planned != null) item.plannedLengthSec = planned;
      item.endedAt = null;
      item.actualDurationSec = null;
      return;
    }
    // A run that finished more than SERVICE_GAP_MS ago gets a new entry.
    if (item) {
      console.log(
        `[service-timeline] "${scrub(title || id)}" went live again ` +
          `${scrub(Math.round((goingLiveAtMs - Date.parse(item.endedAt!)) / 60_000))} min after its last run ended — ` +
          `recording it as a new entry`,
      );
    }
    // A PCO item live more than SERVICE_GAP_MS before the record opened is a carry-over: start it at the record's start and mark it uncounted.
    // PCO's own spelling when it parses; otherwise now, as itemLiveSinceMs and the SPL recorder do. A stamp that will not parse
    // is never stored as a time: nothing could measure the item's length from it.
    const pcoStart = live.liveStartAt;
    let startedAt = pcoStart != null && Number.isFinite(liveStartMs) ? pcoStart : new Date().toISOString();
    if (pcoStart && !Number.isFinite(liveStartMs)) this.noteUnreadableStart(record, title || id, pcoStart);
    let counted: boolean | undefined;
    const recordStartMs = Date.parse(record.startedAt);
    if (Number.isFinite(liveStartMs) && Number.isFinite(recordStartMs) && recordStartMs - liveStartMs > SERVICE_GAP_MS) {
      const carriedMs = recordStartMs - liveStartMs;
      startedAt = record.startedAt;
      counted = false;
      console.log(
        `[service-timeline] "${scrub(title)}" had been live in Planning Center for ` +
          `${scrub(fmtCarryoverDuration(carriedMs))} before this record opened — ` +
          `carried over from an earlier session, not counted`,
      );
    }
    record.items.push({
      itemId: id,
      title,
      sequence: this.nextSequence++,
      plannedLengthSec: planned,
      startedAt,
      endedAt: null,
      actualDurationSec: null,
      preService: live.beforeServiceStart === true, // pre-service default (position-based)
      counted,
    });
  }
}

export const serviceTimelineRecorder = new ServiceTimelineRecorder();

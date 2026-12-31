// spl-recorder.ts — Records max/avg SPL per service-plan item across a live
// service. Driven from the live-poller (the single server-side writer), so it
// never double-counts across multiple kiosk displays.
//
// On each live tick with an item in progress it samples the current SPL meter
// and folds it into that item's running max/avg. Item transitions finalize the
// prior item; a plan change / auto-advance rollover (a new serviceKey) finalizes
// the whole record. Records are keyed ${serviceTypeId}:${planId}:${serviceTimeId ?? YYYY-MM-DD}
// and persisted to disk, so a mid-service restart resumes the same record.

import type { ServiceSplHistory, SplItemHistory, SplMetricsDTO } from "../types/stage.js";
import { serviceDirName } from "./archive/archive-paths.js";
import { partWayServices } from "./archive/merge-marks.js";
import { rebuildSplRecord } from "./archive/rebuild.js";
import { sampleArchive } from "./archive/sample-archive.js";
import { addLeqSample, foldReading } from "./spl-leq.js";
import { broadcast } from "./broadcaster.js";
import { errorMessage } from "./errors.js";
import { isSafeFieldName } from "./safe-key.js";
import { scrub, scrubCause } from "./scrub.js";
import { smaartService } from "./smaart-service.js";
import { splHistoryStore } from "./spl-history-store.js";
import {
  ItemRecorder,
  isStepBackTo,
  itemLiveSinceMs,
  lastItemEntry,
  liveItemTitle,
  plannedLengthSec,
  stampItemEnds,
  type LiveItemTick,
  type NewRecordContext,
  type RecorderStore,
} from "./service-recorder.js";
import { KeyedQueue } from "./write-queue.js";

/** Max cadence for pushing the live record to viewers between item changes. */
const LIVE_BROADCAST_MS = 5_000;

/** Metric preference order, shared with the SPL automation triggers so a rule
 *  that names no metric picks the same one the recorder does. */
export const PREFERRED_METRICS = ["SPL A Slow", "SPL A Fast", "LAeq 10", "SPL Slow", "SPL Fast"];


interface MeterSample {
  meterId: string;
  /** EVERY metric the first meter reported this tick (peak, LAeq, LCeq, …). */
  metrics: Record<string, number>;
}

/** Grab the first meter's full metric set from the live SPL state. */
function pickMeter(spl: SplMetricsDTO | null): MeterSample | null {
  if (!spl || !spl.connected) return null;
  const ids = Object.keys(spl.meters);
  if (ids.length === 0) return null;
  const id = ids[0];
  const meter = spl.meters[id];
  if (!meter || Object.keys(meter.metrics).length === 0) return null;
  return { meterId: id, metrics: meter.metrics };
}

class SplRecorder extends ItemRecorder<ServiceSplHistory> {
  protected readonly label = "spl-recorder";
  protected readonly store: RecorderStore<ServiceSplHistory> = splHistoryStore;
  /** Far longer than the other two: these records are large and a service writes
   *  many samples, so batching matters more than losing a minute on a crash —
   *  which resumeRecord rebuilds from the raw archive anyway. */
  protected readonly persistDebounceMs = 60_000;

  private lastBroadcastAt = 0;
  /** Each close's archive work, in order within one service's folder (see closeArchive). */
  private readonly archiveClosing = new KeyedQueue();

  protected createRecord(ctx: NewRecordContext): ServiceSplHistory {
    return { ...ctx, meterId: null, metricKey: null, endedAt: null, items: [] };
  }

  /** Told by ensureRecord's split and closeIfOpen — see publishClosed's doc on the base class. */
  protected override publishClosed(record: ServiceSplHistory): void {
    broadcast("spl:history", record);
  }

  protected closeItems(items: SplItemHistory[], endIso: string): void {
    stampItemEnds(items, endIso);
  }

  /**
   * Rebuild from the raw archive rather than resuming the stored record.
   *
   * A restart loses everything since the last debounced write — up to a minute
   * here. The raw layer has every sample that arrived, so the aggregates are
   * recomputed from it. Returns the stored record unchanged for a service
   * recorded before the archive existed, which is the old behaviour.
   *
   * A raw file that cannot be read resumes the stored record too, rather than
   * rebuilding from the rows that could: that would replace what is stored with
   * less. Recording carries on either way.
   */
  protected override async resumeRecord(existing: ServiceSplHistory): Promise<ServiceSplHistory> {
    // A merge or an import rewriting the folder (a recording a stuck merge let
    // start): a read now can see files half removed, and rebuild less.
    // A merge that stopped part-way has some of its rows in the other service's folder,
    // and marks that cannot be read may hold one.
    const partWay = () => partWayServices().then((keys) => keys.has(existing.serviceKey), () => true);
    if ((await partWay()) || sampleArchive.isHeld(existing)) {
      console.log(`[spl-recorder] ${scrub(existing.serviceKey)}: its raw folder is being rewritten, or a merge of it is part-way, so the stored record is resumed without a rebuild`);
      return existing;
    }
    const rebuilt = await rebuildSplRecord(existing).catch((err: unknown) => {
      console.error(
        `[spl-recorder] could not rebuild ${scrub(existing.serviceKey)} from the archive on resume (${scrubCause(errorMessage(err))}); resuming the stored record`,
      );
      return null;
    });
    if (rebuilt) console.log(`[spl-recorder] rebuilt ${scrub(existing.serviceKey)} from the archive on resume`);
    return rebuilt ?? existing;
  }

  protected recordTick(live: LiveItemTick, record: ServiceSplHistory): void {
    const title = liveItemTitle(live);
    const itemChanged = this.advanceItem(live);
    if (itemChanged) {
      if (this.currentKey) {
        // The one place a plan-item transition reaches the raw layer, for
        // BOTH item-shaped records — this recorder's and the timeline's,
        // which share a serviceKey. So the row carries what a timeline
        // rebuild needs (id, planned length, pre-service), not just a
        // title: rebuildTimelineRecord is only as good as this row.
        sampleArchive.recordEvent(
          { serviceKey: this.currentKey, serviceDate: record.serviceDate },
          "pco",
          "item",
          title,
          {
            itemId: live.currentItemId,
            plannedLengthSec: plannedLengthSec(live),
            preService: live.beforeServiceStart === true,
          },
        );
      }
    }
    this.recordSample(
      live.currentItemId,
      title,
      live.itemType ?? null,
      pickMeter(smaartService.getLatest()),
      // When PCO says this item went live, NOT our own clock — the same
      // reference the timeline recorder judges a step back by.
      itemLiveSinceMs(live),
    );
    // The record is O(n) and item max/avg move slowly — push on an item change,
    // else at most every LIVE_BROADCAST_MS instead of every tick.
    const now = Date.now();
    if (itemChanged || now - this.lastBroadcastAt >= LIVE_BROADCAST_MS) {
      this.lastBroadcastAt = now;
      broadcast("spl:history", record);
    }
    this.schedulePersist();
  }

  private recordSample(
    itemId: string,
    title: string | null,
    itemType: string | null,
    sample: MeterSample | null,
    /** When PCO says this run went live — see itemLiveSinceMs. */
    goingLiveAtMs: number,
  ): void {
    if (!this.current) return;
    const nowIso = new Date().toISOString();
    const prior = lastItemEntry(this.current.items, itemId);
    let item = prior && isStepBackTo(prior, goingLiveAtMs) ? prior : undefined;
    if (item) {
      if (title && item.title !== title) item.title = title;
      // The plan may not have been loaded when the item first went live.
      if (itemType && item.itemType !== itemType) item.itemType = itemType;
      // An operator stepping back to a closed item reopens it, so finalizePrevItem
      // stamps its real end rather than leaving the earlier one in place.
      item.endedAt = null;
    } else {
      // Belt and braces for the occurrence split (see ensureRecord): an entry whose
      // last run finished more than SERVICE_GAP_MS ago is a RE-RUN and gets its own
      // max/Leq rather than having a second service's levels folded into it.
      if (prior) {
        console.log(
          `[spl-recorder] "${scrub(title || itemId)}" went live again ` +
            `${scrub(Math.round((goingLiveAtMs - Date.parse(prior.endedAt!)) / 60_000))} min after its last run ended — ` +
            `recording it as a new entry`,
        );
      }
      item = {
        itemId,
        title: title ?? "",
        itemType,
        sequence: this.nextSequence++,
        // Keyed by the meter's metric names: no prototype for one to reach.
        metrics: Object.create(null) as SplItemHistory["metrics"],
        maxSpl: null,
        sampleCount: 0,
        startedAt: nowIso,
        endedAt: null,
      };
      this.current.items.push(item);
    }
    // A resumed record's metrics came off disk as a plain object: copied onto
    // one with no prototype, so a meter's "toString" is a metric, not
    // Object.prototype.toString. (Absent on a resumed legacy record.)
    if (!item.metrics || Object.getPrototypeOf(item.metrics) !== null) {
      item.metrics = Object.assign(Object.create(null) as SplItemHistory["metrics"], item.metrics);
    }

    if (sample) {
      if (this.current.meterId == null) {
        this.current.meterId = sample.meterId;
        this.current.metricKey =
          PREFERRED_METRICS.find((k) => k in sample.metrics) ?? Object.keys(sample.metrics)[0] ?? null;
      }
      // Fold EVERY reported metric into its own running max + Leq. The mean is
      // energy-weighted (see spl-leq.ts): a plain average of decibels understates
      // a dynamic item badly, and for LAeq/LCeq it would be an average of averages.
      for (const [key, v] of Object.entries(sample.metrics)) {
        // Passed over: an import refuses a record holding either name, and a
        // box's own export must import (archive-check.ts).
        if (!isSafeFieldName(key)) continue;
        let st = Object.hasOwn(item.metrics, key) ? item.metrics[key] : undefined;
        if (!st) {
          st = { max: null, avg: null, leq: null, count: 0 };
          item.metrics[key] = st;
        }
        foldReading(st, v);
      }
      // Keep the raw readings too. The fold above is lossy by design — max/leq/count
      // cannot be un-averaged — which is why the corrected Leq could not be applied
      // to anything already recorded. See docs/data-archive.md.
      if (this.currentKey) {
        sampleArchive.recordSpl(
          { serviceKey: this.currentKey, serviceDate: this.current.serviceDate },
          itemId,
          item.title,
          sample.metrics,
        );
      }
      // Keep the legacy single-metric fields populated (primary metric) for back-compat.
      const pk = this.current.metricKey;
      // hasOwn, not `in`: metricKey is configured, so it reaches here off disk,
      // and `"constructor" in metrics` is true of any parsed object — which
      // would then average a function into the Leq as NaN. See extern-keyed.ts.
      if (pk && Object.hasOwn(sample.metrics, pk)) {
        const v = sample.metrics[pk];
        item.maxSpl = item.maxSpl == null ? v : Math.max(item.maxSpl, v);
        item.leqSpl = addLeqSample(item.leqSpl ?? null, item.sampleCount, v);
        item.sampleCount += 1;
      }
    }
  }

  /** Close every open item and the record (ItemRecorder), then the raw-archive
   *  files. Only an open record: a second finalize of a closed one (a split
   *  after a stop) would close its archive again mid-taper. */
  protected override finalizeRecord(iso?: string): void {
    const open = this.getOpenRecord();
    if (!open) return;
    super.finalizeRecord(iso);
    const ctx = { serviceKey: open.serviceKey, serviceDate: open.serviceDate };
    // Not awaited: this runs on the live tick. In order within a folder, so a close,
    // reopen and close again cannot land an older manifest over a newer one; apart from
    // every other folder, so one whose write never answers holds up no other service.
    this.archiveClosing.enqueue(serviceDirName(ctx.serviceKey, ctx.serviceDate), () => this.closeArchive(ctx)).catch((err: unknown) => {
      console.error(
        `[spl-recorder] could not write the archive manifest for ${scrub(ctx.serviceKey)} (${scrubCause(errorMessage(err))}); its rows are on disk and are read without it`,
      );
    });
  }

  /**
   * Name what the raw layer captured, then release its writers once their
   * queued rows land, unless the record reopened meanwhile (the mode dropped
   * and the same item came back a tick later): its writers are in use again.
   * Throws when the manifest could not be written; the writers are released
   * either way.
   */
  private async closeArchive(ctx: { serviceKey: string; serviceDate: string }): Promise<void> {
    try {
      await sampleArchive.writeManifest(ctx);
    } finally {
      await sampleArchive.closeService(ctx.serviceKey, () => this.getOpenRecord()?.serviceKey === ctx.serviceKey);
    }
  }
}

export const splRecorder = new SplRecorder();

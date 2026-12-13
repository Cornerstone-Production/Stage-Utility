// service-recorder.ts — the bookkeeping all three service recorders share.
//
// SPL, attendance and service-timeline each record a different thing about the
// same live service, and each had grown its own copy of the same machinery:
// which occurrence is open, when to start a new record, when to close one, and
// how to persist without writing on every tick. The copies drifted, repeatedly,
// and every drift was a real bug found later:
//
//   - the stamp-once guard on `endedAt` existed in one of the three, so a
//     two-service Sunday rewrote the 9am's end to the moment the 11am began and
//     it read as a two-hour service in History and every export
//   - the debounced persist had a `.catch` in one of them, so a failed write in
//     the others was an unhandled rejection — which took the whole server down
//   - `forget()`, added when a delete was found to resurrect itself seconds
//     later, had to be written three times
//
// The persist bodies were character-identical, and two of them carried a comment
// pointing at the third. This is that comment's logical conclusion.
//
// What stays per-recorder is what genuinely differs: how a record is built, what
// resuming one means (SPL rebuilds from the raw archive; the others do not), and
// everything about sampling. The base owns only the lifecycle.

import type { PcoLiveDTO, ServiceTimelineItem } from "../types/stage.js";
import { clockOf } from "./app-timezone.js";
import { runLengthSec } from "./history-item-times.js";
import { inLiveItem, serviceDateKey, serviceRunning, shouldRecordLive } from "./live-service-gate.js";
import { scrub, scrubError } from "./scrub.js";
import { stageController } from "./stage-controller.js";
import { armTimeout, cleared } from "./timers.js";

/**
 * A gap between live-item ticks shorter than this = still the SAME service.
 *
 * A service running past its planned end rolls pickServiceTime on to the next
 * occurrence, and a PCO cache miss does the same, so the key can change while one
 * service is still running — that must NOT split the recording. Services are far
 * enough apart that ten minutes separates them cleanly while bridging any
 * within-service lull.
 *
 * It is NOT on its own how back-to-back services are told apart: the second
 * service's pre-service item goes live seconds after the first service's last,
 * so the gap stays small across a real boundary. See
 * shouldHoldThroughServiceTimeChange, which decides on the new occurrence's own
 * start time and falls back to this gap only when there is no start to read.
 *
 * One definition: this was declared identically in all three recorders.
 *
 * Exported so a recorder can tell a leftover PCO item (still live from BEFORE
 * this record opened) from one that genuinely started within the same service —
 * see openItem in service-timeline-recorder.ts.
 */
export const SERVICE_GAP_MS = 10 * 60_000;

/**
 * The occurrence segment of a service key: PCO's service-time id for this
 * occurrence, or the service's date when PCO names none. The segment that tells
 * the 9am from the 11am (see service-key.ts).
 */
export function liveOccurrence(live: PcoLiveDTO): string {
  return live.serviceTimeId ?? serviceDateKey(live);
}

/** The same segment, read back off a record keyed with it. */
export function recordOccurrence(record: Pick<ServiceRecord, "serviceTimeId" | "serviceDate">): string {
  return record.serviceTimeId ?? record.serviceDate;
}

/** What shouldHoldThroughServiceTimeChange decided, and what announceHold needs to say it. */
type HoldVerdict =
  | { hold: true; why: "no-occurrence" }
  | { hold: boolean; why: "gap" }
  | { hold: false; why: "opening-item" }
  | { hold: false; why: "ended"; untilMs: number }
  | { hold: false; why: "ramp"; untilMs: number | null; gapSinceLive: number; lastRanMs: number }
  | { hold: boolean; why: "clock"; untilMs: number; startsAtMs: number };

/** Where a tick lands — see placeTick. */
type TickPlacement =
  | { kind: "unkeyed" }
  | { kind: "same" }
  | { kind: "held"; verdict: HoldVerdict }
  | {
      kind: "new";
      key: string;
      st: ReturnType<typeof stageController.getState>;
      serviceTypeId: string;
      planId: string;
      date: string;
      verdict: HoldVerdict | null;
    };

/** How often a closed record that still cannot be saved is mentioned again. */
const STILL_FAILING_LOG_MS = 10 * 60_000;

/**
 * One airing of a plan item: its id, and Planning Center's own `live_start_at`
 * for it. Two ticks naming the same airing are the item staying on air, not
 * going live again — compared PCO time to PCO time, so this host's clock never
 * enters into it.
 */
interface Airing {
  itemId: string;
  liveStartAt: string | null;
}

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

/**
 * Is an item going live again a step BACK to an entry still in play, or a
 * genuine second run that deserves its own entry?
 *
 * A step back is what an operator does within a service — jump to the previous
 * song, replay a video. It lands within seconds or minutes of the entry closing.
 * An entry that closed more than SERVICE_GAP_MS ago is finished history: on
 * 18 Sep 2026 a second service's items reopened the first service's, and the
 * first item's recorded length grew to 6753 s.
 *
 * An entry never closed is the same run by definition — say yes, rather than
 * pushing a duplicate alongside an entry that is still open.
 *
 * `goingLiveAtMs` is PCO's `live_start_at` for the run now on air, never this
 * box's clock (see itemLiveSinceMs), and that is what makes a restart safe: an
 * entry closed AFTER the run went live in Planning Center was closed for a LOCAL
 * reason — the server went down, a meter stopped reporting — while the item
 * itself never stopped, so the difference below is negative and it reopens
 * however long the box was away. Judged against `now` instead, half an hour of
 * downtime splits an item that has been on air throughout.
 */
export function isStepBackTo(entry: RecordedItem, goingLiveAtMs: number): boolean {
  if (!entry.endedAt) return true;
  const endedMs = Date.parse(entry.endedAt);
  if (!Number.isFinite(endedMs) || !Number.isFinite(goingLiveAtMs)) return true; // no clock to judge by
  return goingLiveAtMs - endedMs < SERVICE_GAP_MS;
}

/**
 * When the current item went live, as Planning Center reports it.
 *
 * PCO's `live_start_at` is the one clock both recorders can agree on, and the
 * reason this is a shared helper rather than a line in each of them: the SPL
 * recorder judged a step back by its own wall clock instead, so a restart or a
 * meter outage longer than SERVICE_GAP_MS split an item on the SPL record that
 * the timeline record kept whole. Two recorders, one live service, two different
 * answers about what happened.
 *
 * Falls back to now when PCO reports no start — an item that is live with no
 * `live_start_at` has only just been put on air, or the field is missing on an
 * older build, and both mean "now" closely enough.
 */
export function itemLiveSinceMs(live: { liveStartAt: string | null }): number {
  const parsed = live.liveStartAt ? Date.parse(live.liveStartAt) : NaN;
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** A live tick with a plan item on air. */
export type LiveItemTick = PcoLiveDTO & { currentItemId: string };

/**
 * The live item's name, as both item-shaped records write it. `live.label` alone
 * is not it: PCO reports an item live with no label often enough, and the SPL
 * recorder then wrote the numeric ITEM ID into the archive row as the title —
 * two records naming the same item two different things.
 */
export function liveItemTitle(live: PcoLiveDTO): string {
  return live.label ?? live.currentItemTitle ?? "";
}

/** The live item's planned length in seconds, or null when the plan gives none. */
export function plannedLengthSec(live: PcoLiveDTO): number | null {
  return typeof live.lengthSec === "number" && live.lengthSec > 0 ? live.lengthSec : null;
}

/**
 * Close every item still open at `endIso`: the SPL record's whole item close.
 *
 * Also the timeline's when nothing measured how long its last item ran — see
 * reconcile-records.ts, the one caller that can be in that position.
 */
export function stampItemEnds(items: { endedAt: string | null }[], endIso: string): number {
  let stamped = 0;
  for (const it of items) {
    if (it.endedAt) continue;
    it.endedAt = endIso;
    stamped += 1;
  }
  return stamped;
}

/** Close one timeline run at `endIso` and measure it. Whole seconds, never
 *  negative: PCO's `live_start_at` can sit a moment ahead of this host's clock. */
export function closeTimelineItem(item: ServiceTimelineItem, endIso: string): void {
  item.endedAt = endIso;
  item.actualDurationSec = runLengthSec(item.startedAt, endIso);
}

/**
 * Close every timeline item still open at `endIso`, each with its length.
 *
 * Shared by the timeline recorder's own close and the boot-time close of a
 * record a crash left open. That second one had a copy that stamped the end
 * and left `actualDurationSec` null, and nothing computes a length on read, so
 * History's Actual total, the row and the overrun stats all skipped the item.
 */
export function closeTimelineItems(items: ServiceTimelineItem[], endIso: string): void {
  for (const it of items) if (!it.endedAt) closeTimelineItem(it, endIso);
}

/**
 * Fit a record's items to a window that now ends at `endMs`, the same way for
 * every kind of record: an item that started after the end is dropped, and one
 * still running at it (or never closed) is closed there by `close`.
 *
 * A window edit used to clamp the timeline's items and only drop the SPL
 * record's, so the SPL twin of a clamped item kept running past the service.
 * Closing an SPL item moves its end and nothing else: its levels were taken
 * over every sample it had and are not re-derived, since the stored record
 * keeps no samples to take them from (Rebuild from raw does, from the rows).
 *
 * Returns how many items were dropped; the clamp itself deletes nothing.
 */
export function clampItemsToWindow<T extends { startedAt: string; endedAt: string | null }>(
  items: T[],
  endMs: number,
  close: (item: T, endIso: string) => void,
): { kept: T[]; dropped: number } {
  const kept = items.filter((it) => Date.parse(it.startedAt) <= endMs);
  const endIso = new Date(endMs).toISOString();
  for (const it of kept) {
    if (it.endedAt == null || Date.parse(it.endedAt) > endMs) close(it, endIso);
  }
  return { kept, dropped: items.length - kept.length };
}

/**
 * The later of two record ends, as stored: the end a record merged from both
 * should carry. An end that will not parse counts as absent; when neither
 * parses, the first one stands.
 *
 * One rule for every kind. History's merge took the timeline's end from its
 * latest ITEM end and the other two from the later record end, so a target
 * whose window outlasted its last item had its timeline cut back to that item
 * while its attendance and sound kept their window.
 */
export function laterEnd(a: string | null, b: string | null): string | null {
  const ta = a == null ? Number.NaN : Date.parse(a);
  const tb = b == null ? Number.NaN : Date.parse(b);
  if (!Number.isFinite(tb)) return a;
  if (!Number.isFinite(ta)) return b;
  return tb > ta ? b : a;
}

/** The identity every service record carries. */
export interface ServiceRecord {
  serviceKey: string;
  serviceTypeId: string | null;
  planId: string | null;
  serviceDate: string;
  serviceTimeId: string | null;
  startedAt: string;
  endedAt: string | null;
  /**
   * The item this record OPENED with — the first live item id any of the three
   * recorders saw for this occurrence. Set once, by ensureRecord's
   * captureOpeningItem, and never overwritten.
   *
   * SPL and attendance keep no item list of their own to derive this from
   * later (attendance keeps none at all; SPL's is per-metric, not ordered by
   * arrival), so it travels on the record itself — one field, set in one
   * place, read by all three. Persisted, so a restart mid-hold still knows it.
   * Absent (undefined) on a record made before this existed, which is treated
   * the same as null: unknown, so shouldHoldThroughServiceTimeChange falls
   * back to the ten-minute/gap rule alone.
   */
  openingItemId?: string | null;
}

/** The slice of a keyed store the lifecycle needs. */
export interface RecorderStore<T> {
  get(serviceKey: string): Promise<T | null>;
  upsert(record: T): Promise<void>;
  /** Remove one record; true when it was there. */
  delete(serviceKey: string): Promise<boolean>;
  /** Throws when this key's record is on disk and could not be read. */
  assertReadable(serviceKey: string): Promise<void>;
}

/** Everything a fresh record needs that comes from the plan, not the recorder. */
export interface NewRecordContext {
  serviceKey: string;
  serviceTypeId: string;
  serviceTypeName: string | null;
  planId: string;
  planTitle: string | null;
  seriesTitle: string | null;
  serviceDate: string;
  serviceTimeId: string | null;
  serviceTimeStartsAt: string | null;
  startedAt: string;
}

export abstract class ServiceRecorder<T extends ServiceRecord> {
  /** The record being written, or the last one written. Not nulled on close —
   *  the attendance taper and every resume path read it after the service ends. */
  protected current: T | null = null;
  protected currentKey: string | null = null;
  /** Last live-item tick, for measuring the gap between services. */
  protected lastLiveAt = 0;
  /** The first tick that saw the service NOT running (Planning Center left
   *  item mode, or sat past SERVICE END) after the last running tick, or an
   *  older stop. Later than the last running tick means the service stopped
   *  there, which silence alone (no ticks at all) does not. */
  private stoppedAt = 0;
  /** The record attendance split off when the next service's arrival ramp
   *  began, and when its service last ran, until the next item goes live: if
   *  that item is the airing the service stopped on, it goes back there. See
   *  ensureRecord for when a split arms it. */
  private splitOnRamp: {
    key: string;
    lastRanMs: number;
    openingItemId: string | null;
    /** Where the lull began: the stop. Going back returns only what the ramp
     *  record took from here on, so a record the split resumed keeps what it
     *  already held. */
    lullFrom: string;
    /** The last record opened while armed, when it was created. */
    createdKey?: string;
    /** The last record opened while armed, when it was resumed: a shallow copy
     *  taken before it reopened, so its own fields are as stored but its
     *  arrays are the live record's (restoreAfterGoBack reads no array).
     *  Going back puts back what the lull changed in it. */
    resumedAs?: T;
  } | null = null;
  /** Re-entrancy latch: the poller fires every tick and onLiveTick awaits I/O. */
  protected busy = false;
  private dirty = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by forget(). ensureRecord captures it before its awaits and abandons
   *  the record if it changed, so a delete cannot be undone by a tick that was
   *  already in flight when it landed. */
  private generation = 0;
  /** The `<old>→<new>` service-time transition already logged, so the hold
   *  decision is announced once and not on every tick for the length of an
   *  overrun. Cleared when a record is established. */
  private loggedServiceTimeChange: string | null = null;
  /** The item captureOpeningItem last declined as already on air, so the skip
   *  is announced once rather than on every tick it stays live. Cleared when a
   *  record is established. */
  private loggedSkippedOpener: string | null = null;
  /** The airing on the last tick this recorder handled. */
  private lastAiring: Airing | null = null;
  /** The airing already on when the current record was established — see
   *  captureOpeningItem. */
  private inheritedAiring: Airing | null = null;
  /** Closed records whose save failed, by key — see saveClosed. */
  private unsaved = new Map<string, T>();
  /** Keys forget() was called for since ensureRecord last began establishing
   *  a record. ensureRecord clears it before its awaits and checks its key
   *  after: forget() of anything but `current` does not bump the generation, so
   *  a delete landing while a held copy or a stored record is being resumed is
   *  caught here, and so is not mistaken for a retry that saved a held copy
   *  (both take it out of `unsaved`). Cleared on every establish, so it holds
   *  only what was forgotten since the last one. */
  private forgotten = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** When retryUnsaved last said the saves are still failing. */
  private stillFailingLoggedAt = 0;

  protected abstract readonly label: string;
  protected abstract readonly store: RecorderStore<T>;
  /** How long to wait before writing after a change. SPL batches far more
   *  aggressively than the others because its records are large. */
  protected abstract readonly persistDebounceMs: number;

  /** Build a record for an occurrence this box has not recorded before. */
  protected abstract createRecord(ctx: NewRecordContext, live: PcoLiveDTO): T;

  /**
   * Publish a record this recorder just closed, on this recorder's own channel,
   * in the same shape a live push already uses (broadcastTimeline for the
   * timeline recorder; `broadcast("…:history", record)` for the other two).
   *
   * Called by both closes: ensureRecord's split path below and closeIfOpen
   * (Planning Center left the service). The split finalizes and persists the
   * OUTGOING record and then moves straight on to the incoming one; before it
   * called this, the new record's first push was the only broadcast a split
   * ever produced, so a History page open at the moment of a split never heard
   * the old occurrence close and kept showing it "recording" until the page
   * was reloaded (24 Sep 2026, all three recorders). Neither publishes a record
   * deleted in History while its save was out: the page would show it again.
   */
  protected abstract publishClosed(record: T): void;

  /**
   * Prepare a stored record for further writing.
   *
   * Default is to take it as-is. SPL overrides: a restart loses everything since
   * the last debounced write, and its raw archive has every sample that arrived,
   * so it rebuilds rather than resuming a record that is short by up to a minute.
   */
  protected async resumeRecord(existing: T): Promise<T> {
    return existing;
  }

  /** Called once a record has just been established or resumed. */
  protected onRecordEstablished(): void {}

  /** Active in-progress record (for hydration), or the last one recorded. */
  getCurrent(): T | null {
    return this.current;
  }

  /**
   * The record this recorder is writing, or null once it has closed.
   *
   * `current` alone is not that: it is kept after the close, on purpose (the
   * attendance taper and every resume read it), so a test for its presence
   * answered with Sunday's record for the rest of the week.
   */
  getOpenRecord(): T | null {
    return this.current != null && this.current.endedAt == null ? this.current : null;
  }

  /**
   * One service's record: this recorder's own in-memory copy while that
   * service is still recording, else the store's. The store lags an open
   * record by up to one debounced persist (schedulePersist), so a service
   * started seconds ago, or one just resumed and rebuilt, reads null or an
   * older copy from the store alone. A closed record is on disk as it closes,
   * and the store may since hold a newer copy (an archive import), so it is
   * never preferred. Every per-service read route answers through this.
   *
   * A closed record whose save failed is the exception: the store does not
   * have it yet, so the copy saveClosed is holding answers instead.
   *
   * Throws, rather than answering null, for a record on disk that could not be
   * read: null reads as "never recorded", and the baptism lane answered an
   * unread service with no baptisms. The recorder's own lookup in ensureRecord
   * does not come through here, so a recording is never stopped by it.
   */
  async getRecord(serviceKey: string): Promise<T | null> {
    const live = this.getOpenRecord();
    if (live?.serviceKey === serviceKey) return live;
    const unsaved = this.unsaved.get(serviceKey);
    if (unsaved) return unsaved;
    await this.store.assertReadable(serviceKey);
    return this.store.get(serviceKey);
  }

  /**
   * Is this recorder writing to `serviceKey` right now?
   *
   * `currentKey` alone does not answer that: it is set when a record is
   * established and only cleared by forget(), so it still names last Sunday's
   * service on Tuesday. Liveness needs all three — the recorder holds this key,
   * the record is still open, and a live item ticked within the gap that
   * separates one occurrence from the next.
   *
   * This is what makes editing history safe to reason about. Deleting, merging
   * or re-windowing a record the recorder is actively appending to is a race no
   * ordering of forget() and upsert() wins: the operator's edit and the next
   * tick are both correct about what they hold, and one of them loses. The
   * routes refuse instead, so there is nothing to lose.
   */
  isRecording(serviceKey: string): boolean {
    if (this.currentKey !== serviceKey || !this.getOpenRecord()) return false;
    return this.lastLiveAt !== 0 && Date.now() - this.lastLiveAt < SERVICE_GAP_MS;
  }

  /** Is this recorder holding a closed record for `serviceKey` that it could
   *  not save yet? History edits refuse such a service — see history-edit.ts. */
  isHolding(serviceKey: string): boolean {
    return this.unsaved.has(serviceKey);
  }

  /**
   * Drop an in-memory record so a delete of it is not undone.
   *
   * Deleting a record removes the file and the store's cache entry, but the
   * recorder still holds it; ensureRecord short-circuits on a matching key, keeps
   * appending, and the debounced persist recreates the file seconds later. The row
   * reappears and the delete reads as broken. Merging had the same shape. A
   * closed record still waiting on a retried save is dropped for the same reason.
   *
   * Only dropping `current` bumps the generation. A tick mid-split still holds
   * the outgoing record as `current`, and a bump for a held copy alone made it
   * abandon the split there, so the next service's items went into the closed
   * one. ensureRecord guards its resume of a held copy or stored record itself.
   */
  forget(serviceKey: string): boolean {
    const wasUnsaved = this.unsaved.delete(serviceKey);
    this.forgotten.add(serviceKey);
    if (this.currentKey !== serviceKey && this.current?.serviceKey !== serviceKey) return wasUnsaved;
    this.cancelPersist();
    this.current = null;
    this.currentKey = null;
    this.generation += 1;
    return true;
  }

  /**
   * Close the current record.
   *
   * Subclasses override to close their own items and then call `super`. The
   * `endedAt` stamp happens ONCE: ensureRecord finalises again on a key change,
   * and re-stamping pushes a closed record's end forward — on a two-service
   * Sunday the 9am's end became the moment the 11am began.
   */
  protected finalizeRecord(iso = new Date().toISOString()): void {
    const open = this.getOpenRecord();
    if (open) open.endedAt = iso;
  }

  /**
   * The gap since the last tick of a running service (Infinity before the
   * first), and this tick counted when `running`.
   *
   * The gap is what tells the same service from the next one when the new
   * occurrence has no start time (shouldHoldThroughServiceTimeChange), so all
   * three recorders must count the same ticks: those of a running service,
   * never the ticks parked past SERVICE END.
   */
  protected noteLiveTick(running: boolean): number {
    const now = Date.now();
    const gap = this.lastLiveAt === 0 ? Infinity : now - this.lastLiveAt;
    if (running) this.lastLiveAt = now;
    else if (this.stoppedAt <= this.lastLiveAt) this.stoppedAt = now;
    return gap;
  }

  /**
   * Close the open record because the service stopped: finalize, save, publish.
   * Returns false when nothing was open.
   *
   * The one close for "Planning Center left the service" — the mode dropped out
   * of item, or the plan went past SERVICE END. Self-healing: an item going live
   * again reopens the record.
   */
  protected async closeIfOpen(): Promise<boolean> {
    const open = this.getOpenRecord();
    if (!open) return false;
    const gen = this.generation;
    this.finalizeRecord();
    await this.saveClosed(open);
    if (gen === this.generation) this.publishClosed(open); // not a record deleted while it saved
    return true;
  }

  protected schedulePersist(): void {
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = armTimeout(() => {
      this.persistTimer = null;
      if (!this.dirty || !this.current) return;
      this.persistNow(this.current);
    }, this.persistDebounceMs);
  }

  /** Write the open record now. Never throws: nothing upstream of a timer or a
   *  live tick can catch it. A failed write costs the samples since the last
   *  one, and the next persist tries again. */
  private persistNow(record: T): void {
    this.dirty = false;
    void this.store
      .upsert(record)
      .catch((err) => console.error(`[${this.label}] persist failed: ${scrubError(err)}`));
  }

  /**
   * Save a record this recorder has just closed. Never throws.
   *
   * Every close is on the live tick: a write that threw at the split left
   * currentKey unchanged, so every later tick threw again and the next service
   * went unrecorded. A failed save is logged, the record is held here, and the
   * save is retried every persistDebounceMs. Held in memory only: a restart
   * before it lands loses it, and the log says so.
   */
  protected async saveClosed(record: T): Promise<void> {
    // forget() of `current` bumps this. A record that is no longer current (the
    // outgoing one, saved again after takeAfterStop) is told by `forgotten`,
    // which every establish clears, so an entry there is a delete or an edit.
    const gen = this.generation;
    try {
      await this.store.upsert(record);
      this.unsaved.delete(record.serviceKey);
    } catch (err) {
      if (gen !== this.generation || this.forgotten.has(record.serviceKey)) {
        // Deleted or edited in History while the write was out. Holding it
        // would write it back over the operator's change once the disk recovers.
        console.error(
          `[${this.label}] could not save ${scrub(record.serviceKey)} (${scrubError(err)}), and it was changed in History meanwhile; not retried`,
        );
        return;
      }
      if (!this.unsaved.has(record.serviceKey)) {
        this.stillFailingLoggedAt = Date.now();
        console.error(
          `[${this.label}] could not save ${scrub(record.serviceKey)} (${scrubError(err)}); recording carries on, and the save is retried every ${Math.round(this.persistDebounceMs / 1000)} s. A restart before it lands loses that service.`,
        );
      }
      this.unsaved.set(record.serviceKey, record);
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.retryTimer = armTimeout(() => {
      this.retryTimer = null;
      void this.retryUnsaved();
    }, this.persistDebounceMs);
  }

  private async retryUnsaved(): Promise<void> {
    let lastErr: unknown = null;
    for (const [key, record] of [...this.unsaved]) {
      // Re-read each time round: forget() or a resume may have taken it while
      // the previous write was awaited.
      if (this.unsaved.get(key) !== record) continue;
      try {
        await this.store.upsert(record);
      } catch (err) {
        lastErr = err; // still held, so still retried; said below, not per attempt
        continue;
      }
      if (this.unsaved.get(key) === record) this.unsaved.delete(key);
      console.log(`[${this.label}] saved ${scrub(key)} on retry`);
    }
    if (this.unsaved.size === 0) return;
    if (lastErr && Date.now() - this.stillFailingLoggedAt >= STILL_FAILING_LOG_MS) {
      this.stillFailingLoggedAt = Date.now();
      console.error(
        `[${this.label}] still could not save ${[...this.unsaved.keys()].map(scrub).join(", ")} (${scrubError(lastErr)}); still retrying`,
      );
    }
    this.scheduleRetry();
  }

  private cancelPersist(): void {
    this.persistTimer = cleared(this.persistTimer);
    this.dirty = false;
  }

  /**
   * The key changed while the SAME plan, on the SAME date, is still live. Is this
   * one service whose occurrence id moved under it, or the next service starting?
   *
   * The gap between live ticks cannot tell them apart. Back-to-back services share
   * a plan, and the second service's pre-service item goes live seconds after the
   * first one's last item, so `gapSinceLive` stays at seconds across the boundary —
   * on 18 Sep 2026 that merged two services into one record whose first item read
   * as 1h 52m long and whose second service had no record at all.
   *
   * The new occurrence's own start time does tell them apart. `pickServiceTime`
   * rolls to the NEXT occurrence when a service runs past its planned end, and a
   * PCO cache miss does the same — in both the occurrence now selected is still in
   * the future. So: hold only while the new occurrence starts more than
   * SERVICE_GAP_MS from now. One that has begun, or is about to, is a new service.
   *
   * Two cases keep the old gap rule, because there is no occurrence start to
   * compare: PCO reporting no serviceTimeId at all (a cache miss — the key falls
   * back to the date), and an occurrence with no `serviceTimeStartsAt`. A record
   * opened before PCO knew its occurrence (`serviceTimeId` null on the record) also
   * holds: that is the same cache miss resolving, not a second service.
   *
   * Known residual: where the first occurrence carries an explicit `ends_at`,
   * pickServiceTime rolls over at that end rather than at the next occurrence's
   * start, so up to SERVICE_GAP_MS of the second service's pre-service can still
   * land in the first record before the split. That is the same window the
   * overrun case needs, and it is bounded — not the unbounded merge this fixes.
   *
   * One more thing beats the clock: the OPENING item of this record going live
   * again while held (Doors, tonight) is the next service actually starting,
   * whatever the ten-minute rule still says — an operator does not restart a
   * service's first item mid-overrun, but the next service always starts with
   * one. A reprise of any OTHER item (a song, a step back) is not evidence of
   * that and keeps holding. See openingItemId / captureOpeningItem.
   *
   * And a service that has ENDED is held only for itself. Once Planning Center
   * has left the service (the record closed, or a tick saw it not running) and
   * nothing has run for SERVICE_GAP_MS, an item put on air after the service
   * last ran (a walk-in loop half an hour before the next service, a slide
   * check) is the next service's, however far away that starts: holding
   * reopened the finished record and filed the item there. What still holds is
   * a brief lull (a mode drop mid-service, back within the gap, on any item),
   * the airing the service stopped on coming back (it went live before the
   * service stopped), and silence: no ticks at all, a Planning Center outage
   * mid-overrun, is no evidence the service ended.
   *
   * Judged by the ticks rather than by the record's end alone, because
   * attendance can still hold the record open on the next service's arrival
   * ramp. Judged by Planning Center's live_start_at rather than the item id,
   * because back-to-back services share a plan, so the next service's items
   * carry the same ids.
   *
   * Pure: it decides and says nothing. announceHold logs the decision, and only
   * ensureRecord calls that, so occurrenceFor can ask the same question of a tick
   * the recorder has not acted on yet without logging a split that never happens.
   */
  private shouldHoldThroughServiceTimeChange(
    live: PcoLiveDTO,
    serviceTimeId: string | null,
    gapSinceLive: number,
  ): HoldVerdict {
    const from = this.current?.serviceTimeId ?? null;
    const startsAtMs = live.serviceTimeStartsAt ? Date.parse(live.serviceTimeStartsAt) : NaN;

    // An ended service is held only for itself. Only once a running tick has
    // been seen: with none since this process started, there is nothing to
    // say the service stopped.
    const lastRanMs = Date.now() - gapSinceLive;
    const ran = Number.isFinite(gapSinceLive);
    const stopped = this.current?.endedAt != null || this.stoppedAt > lastRanMs;
    const endedLongEnough = ran && stopped && gapSinceLive >= SERVICE_GAP_MS;

    if (serviceTimeId == null || from == null) {
      // No two occurrences to compare: the record opened before Planning Center
      // knew its occurrence, and this is that cache miss resolving. Except with no
      // item live, once the service this record covered has stopped and had its
      // gap: that is the next occurrence's arrival ramp, the same as below, and
      // holding there kept sampling its arrivals into the finished record.
      const coveredARun = this.current != null && lastRanMs >= Date.parse(this.current.startedAt);
      if (serviceTimeId != null && endedLongEnough && coveredARun && live.currentItemId == null) {
        return { hold: false, why: "ramp", untilMs: Number.isFinite(startsAtMs) ? startsAtMs - Date.now() : null, gapSinceLive, lastRanMs };
      }
      return { hold: true, why: "no-occurrence" };
    }
    // An Infinity gap is no running tick in this process: no evidence of one.
    if (!Number.isFinite(startsAtMs)) return { hold: !Number.isFinite(gapSinceLive) || gapSinceLive < SERVICE_GAP_MS, why: "gap" };

    const untilMs = startsAtMs - Date.now();
    const hold = untilMs > SERVICE_GAP_MS;

    const airedSinceItRan = live.currentItemId != null && itemLiveSinceMs(live) > lastRanMs;
    if (hold && endedLongEnough && airedSinceItRan) return { hold: false, why: "ended", untilMs };
    // No item at all (attendance on the next service's arrival ramp): the
    // stopped service has had its gap, so this is the next one's ramp.
    // ensureRecord remembers the record it splits off (splitOnRamp).
    if (hold && endedLongEnough && live.currentItemId == null) {
      return { hold: false, why: "ramp", untilMs, gapSinceLive, lastRanMs };
    }

    // The opening item overrides a hold outright.
    const openingItemId = this.current?.openingItemId ?? null;
    if (hold && openingItemId != null && live.currentItemId === openingItemId) {
      return { hold: false, why: "opening-item" };
    }
    return { hold, why: "clock", untilMs, startsAtMs };
  }

  /**
   * Say what shouldHoldThroughServiceTimeChange decided, once per transition.
   * `stopped` is the record of the service that stopped: the armed go-back's when
   * a ramp record is being split again, else the open record. What is closed is
   * always the open record.
   */
  private announceHold(verdict: HoldVerdict, live: PcoLiveDTO, stopped: string): void {
    // Logged unconditionally, not through loggedServiceTimeChange: the split
    // this announces changes currentKey on THIS tick, so this transition is
    // never asked about again and nothing can double-log it.
    if (verdict.why === "opening-item") {
      console.log(
        `[service-recorder] ${this.label}: "${scrub(live.label ?? live.currentItemTitle ?? live.currentItemId ?? "")}" went live again during the hold — the next service has begun, closing ${scrub(this.current?.serviceKey ?? "the open record")} and opening a new record`,
      );
      return;
    }
    if (verdict.why === "ended") {
      console.log(
        `[service-recorder] ${this.label}: "${scrub(live.label ?? live.currentItemTitle ?? live.currentItemId ?? "")}" went live after the service in ${scrub(stopped)} stopped, ${Math.round(verdict.untilMs / 60_000)} min before service time ${live.serviceTimeId} — the next service's, closing ${this.current?.serviceKey ?? "the open record"} and opening a new record`,
      );
      return;
    }
    if (verdict.why === "ramp") {
      const closing = this.current?.serviceKey ?? "the open record";
      // Two calls, not one with a ternary: the log-injection scan reads each
      // call's argument and cannot follow a ternary.
      if (verdict.untilMs == null) {
        console.log(
          `[service-recorder] ${this.label}: the service in ${scrub(stopped)} stopped ${Math.round(verdict.gapSinceLive / 60_000)} min ago, and service time ${live.serviceTimeId} has no start time — its arrivals are the next service's, closing ${scrub(closing)} and opening a new record`,
        );
      } else {
        console.log(
          `[service-recorder] ${this.label}: the service in ${scrub(stopped)} stopped ${Math.round(verdict.gapSinceLive / 60_000)} min ago, and service time ${live.serviceTimeId} starts in ${Math.round(verdict.untilMs / 60_000)} min — its arrivals are the next service's, closing ${scrub(closing)} and opening a new record`,
        );
      }
      return;
    }
    if (verdict.why !== "clock") return;
    const { hold, untilMs, startsAtMs } = verdict;
    const from = this.current?.serviceTimeId ?? null;
    const serviceTimeId = live.serviceTimeId;
    // Keyed on the decision as well as the transition: a hold announced 35
    // minutes out is followed, ten minutes out, by the split it was holding
    // for, and that split is news too. Keyed on the transition alone, it was
    // silent: the log read "holding" and never said the record closed.
    const transition = `${from}→${serviceTimeId}:${hold ? "hold" : "split"}`;
    if (this.loggedServiceTimeChange !== transition) {
      this.loggedServiceTimeChange = transition;
      const closing = `closing ${this.current?.serviceKey ?? "the open record"} and opening a new record`;
      console.log(
        hold
          ? `[service-recorder] ${this.label}: service time ${from} → ${serviceTimeId}, holding the open record (next occurrence starts in ${Math.round(untilMs / 60_000)} min)`
          : untilMs > 0
            ? `[service-recorder] ${this.label}: service time ${from} → ${serviceTimeId} starts in ${Math.max(1, Math.round(untilMs / 60_000))} min, ${closing}`
            : `[service-recorder] ${this.label}: service time ${from} → ${serviceTimeId} began at ${clockOf(startsAtMs)}, ${closing}`,
      );
    }
  }

  /**
   * Remember the item THIS record opened with — the first live tick to reach
   * here with an item id, whichever recorder sees it first.
   *
   * The timeline and SPL recorders only call ensureRecord once an item is
   * live, so this fires the moment their record is created. Attendance can
   * establish a record during the pre-service arrival ramp with no item live
   * yet (see attendance-phase.ts), so its record's openingItemId starts null
   * and this backfills it on whichever later tick brings the first real item —
   * the same value the other two captured, because this is the one place any
   * of the three ever sets it. Never overwritten once set, so a resumed or
   * reopened record keeps the value it was created with.
   *
   * Skips an item that was already on air before this record opened, which
   * never was its first item: the airing the tick before the record was
   * established was already showing (the previous service's overrun closing
   * item, carried across the ten-minute split), or one live for longer than
   * SERVICE_GAP_MS before the record opened (a rehearsal leftover, seen first
   * after a restart). Adopting either let a hold split at that item's own later,
   * genuine run. The next item to go live becomes the opener; if none does, the
   * hold falls back to the ten-minute rule alone, the v1.23.0 behaviour. A late
   * first tick for a genuine opener is not a skip: the airing test is PCO time
   * against PCO time, and the fallback allows the whole service gap.
   */
  private captureOpeningItem(live: PcoLiveDTO): void {
    if (!this.current || this.current.openingItemId != null || !live.currentItemId) return;
    const inherited =
      this.inheritedAiring?.itemId === live.currentItemId && this.inheritedAiring.liveStartAt === live.liveStartAt;
    const opened = Date.parse(this.current.startedAt);
    const longBefore = Number.isFinite(opened) && opened - itemLiveSinceMs(live) > SERVICE_GAP_MS;
    if (inherited || longBefore) {
      if (this.loggedSkippedOpener !== live.currentItemId) {
        this.loggedSkippedOpener = live.currentItemId;
        console.log(
          `[service-recorder] ${this.label}: "${scrub(live.label ?? live.currentItemTitle ?? live.currentItemId)}" was already on air before this record opened — not treating it as the opening item`,
        );
      }
      return;
    }
    this.current.openingItemId = live.currentItemId;
  }

  /**
   * Which record this tick belongs to: ensureRecord's decision, made without
   * acting on it, so occurrenceFor can ask it of a tick the recorder has not
   * reached yet and get the answer ensureRecord will act on.
   *
   *   - "unkeyed": PCO has no service type or plan selected, so no key can be
   *     made; `current`, if any, carries on.
   *   - "same": the tick's key is the current record's.
   *   - "held": a different key, held in the current record — see below.
   *   - "new": a different key that gets its own record.
   *
   * `st` is the stage state the caller captured, and `backKey` the stopped
   * service's record when attendance goes back to it (ensureRecord): that key,
   * and no hold. occurrenceFor passes neither.
   */
  protected placeTick(
    live: PcoLiveDTO,
    gapSinceLive: number,
    st: ReturnType<typeof stageController.getState> = stageController.getState(),
    backKey: string | null = null,
  ): TickPlacement {
    const serviceTypeId = st.serviceTypeId;
    const planId = st.planId;
    if (!serviceTypeId || !planId) return { kind: "unkeyed" };
    const date = serviceDateKey(live);
    // Separate back-to-back services sharing one plan by the PCO service-time
    // occurrence (9am vs 11am). Fall back to the date when none is known.
    const serviceTimeId = live.serviceTimeId;
    // Going back (see ensureRecord): the stopped service's record, never held.
    const key = backKey ?? `${serviceTypeId}:${planId}:${liveOccurrence(live)}`;
    if (this.currentKey === key && this.current) return { kind: "same" };

    // Hold the open record through a serviceTimeId change WITHIN one live service
    // — see SERVICE_GAP_MS.
    //
    // Only while there is a service to hold for: the record is still open, or a
    // plan item is live (an item coming back after a mode drop resumes the
    // closed record, as SPL and the timeline do). A closed record and no item
    // live is a service that has ended, and the tick is the attendance ramp for
    // the NEXT occurrence; holding there appended its arrivals to the finished
    // record, after its end, until the hold released ten minutes before the
    // next start.
    const verdict =
      backKey == null &&
      this.current &&
      (this.current.endedAt == null || inLiveItem(live)) &&
      this.current.serviceTypeId === serviceTypeId &&
      this.current.planId === planId &&
      this.current.serviceDate === date
        ? this.shouldHoldThroughServiceTimeChange(live, serviceTimeId, gapSinceLive)
        : null;
    if (verdict?.hold) return { kind: "held", verdict };
    return { kind: "new", key, st, serviceTypeId, planId, date, verdict };
  }

  /**
   * Make sure `current` is the record for the occurrence this tick belongs to.
   *
   * Returns nothing on purpose. An earlier version returned a boolean described
   * as "false = could not establish a record, bail" — but it also returns early
   * when PCO momentarily has no serviceTypeId while `current` still holds a
   * perfectly good open record, and bailing there would drop samples on every
   * cache blip mid-service. Callers test `this.current`, which is the question
   * they actually mean.
   */
  protected async ensureRecord(live: PcoLiveDTO, gapSinceLive = Infinity): Promise<void> {
    // Captured before the awaits below. forget() bumps it, so a delete landing
    // while this waits on the store abandons the work rather than re-assigning
    // this.current and writing the deleted record straight back.
    const gen = this.generation;
    const priorAiring = this.lastAiring;
    this.lastAiring = live.currentItemId ? { itemId: live.currentItemId, liveStartAt: live.liveStartAt } : null;

    // Captured, not re-read: the go-back lookup below awaits, and the operator
    // could switch plans mid-tick — this record belongs to the plan that was
    // selected when the tick began. placeTick is handed the same state.
    const st = stageController.getState();
    const tickTypeId = st.serviceTypeId;
    const tickPlanId = st.planId;
    if (!tickTypeId || !tickPlanId) return; // can't key a record yet

    // The airing the service stopped on, back after attendance split onto the
    // next service's ramp (see shouldHoldThroughServiceTimeChange): the item
    // recorders hold it for that service, so attendance goes back to it. Any
    // other item is the next service starting. Only to a record of this plan
    // that is there.
    //
    // Only where the item recorders would hold too: the next start still more
    // than SERVICE_GAP_MS away, and not the record's opening item (both split
    // there; see shouldHoldThroughServiceTimeChange).
    const back = live.currentItemId ? this.splitOnRamp : null;
    if (live.currentItemId) this.splitOnRamp = null;
    const startsAtMs = live.serviceTimeStartsAt ? Date.parse(live.serviceTimeStartsAt) : NaN;
    let goingBack = false;
    let lookedBack = false;
    if (
      back &&
      back.key !== this.currentKey &&
      back.key.startsWith(`${tickTypeId}:${tickPlanId}:`) &&
      itemLiveSinceMs(live) <= back.lastRanMs &&
      live.currentItemId !== back.openingItemId &&
      startsAtMs - Date.now() > SERVICE_GAP_MS
    ) {
      // Cleared here rather than below, so a History delete of that record
      // during the lookup is still seen after the resume (see forgotten).
      this.forgotten.clear();
      lookedBack = true;
      const there = this.unsaved.has(back.key) || (await this.store.get(back.key)) != null;
      if (gen !== this.generation) return; // forgotten while we waited
      if (there) {
        goingBack = true;
        console.log(
          `[service-recorder] ${this.label}: "${scrub(live.label ?? live.currentItemTitle ?? live.currentItemId ?? "")}" came back on the airing ${scrub(back.key)} stopped on — back to that record`,
        );
      }
    }

    const place = this.placeTick(live, gapSinceLive, st, goingBack ? back!.key : null);
    if (place.kind === "unkeyed") return; // can't key a record yet
    if (place.kind === "same") {
      this.captureOpeningItem(live); // backfill for a record that opened before any item was live
      return;
    }
    // The service that stopped is the armed go-back's, when a ramp record is being split again.
    const stopped = (back ?? this.splitOnRamp)?.key ?? this.current?.serviceKey ?? "the open record";
    if (place.verdict) this.announceHold(place.verdict, live, stopped);
    if (place.kind === "held") return;
    const { key, serviceTypeId, planId, date } = place;
    const serviceTimeId = live.serviceTimeId;

    // Only one establish runs at a time (each recorder's busy latch), so what
    // was forgotten before this one began cannot matter to it.
    if (!lookedBack) this.forgotten.clear();

    // Key changed → finalize + persist the outgoing record, then publish it on
    // this recorder's own channel — see publishClosed's doc above. Closed where
    // the service stopped, when a tick saw it stop after it last ran: attendance
    // can hold a record open on the arrival ramp after Planning Center left the
    // service, and the split that ends that hold comes later.
    let moveFrom: { outgoing: T; stopIso: string; back?: boolean } | null = null;
    if (this.current) {
      // Not going back (the stop belongs to the record being returned to, even
      // when the ramp record resumed one that opened earlier), not a ramp
      // record split off while a go-back is armed (the stop is the armed
      // record's, whatever start a resumed one was stored with), and not a stop
      // from before this record opened.
      const armed = this.splitOnRamp != null; // cleared above on any tick with an item live
      const stoppedSinceItRan =
        !goingBack &&
        !armed &&
        Number.isFinite(gapSinceLive) &&
        this.stoppedAt > Date.now() - gapSinceLive &&
        this.stoppedAt >= Date.parse(this.current.startedAt); // a stop before this record opened is another's
      const stopIso = stoppedSinceItRan ? new Date(this.stoppedAt).toISOString() : undefined;
      // A go-back is armed only by the record that stopped. A ramp record split
      // again while one is armed (onto a later service time's ramp, or that
      // service starting) is part of the same lull: the airing that would come
      // back is the stopped service's, so the armed go-back is kept. The counts
      // that ramp record took stay in it, and that is logged.
      if (armed) {
        console.log(
          `[service-recorder] ${this.label}: ${scrub(this.current.serviceKey)} split off while ${scrub(this.splitOnRamp!.key)} could still come back; if it does, the counts ${scrub(this.current.serviceKey)} took stay in it`,
        );
      } else if (place.verdict?.why === "ramp" && stopIso) {
        this.splitOnRamp = {
          key: this.current.serviceKey,
          lastRanMs: place.verdict.lastRanMs,
          openingItemId: this.current.openingItemId ?? null,
          lullFrom: stopIso,
        };
      }
      this.finalizeRecord(stopIso);
      const outgoing = this.current;
      if (stopIso) moveFrom = { outgoing, stopIso };
      // Going back: what the ramp record took from where the lull began is the
      // stopped service's, as the item recorders keep it. What it held before
      // (a record the split resumed) stays its own.
      else if (goingBack) moveFrom = { outgoing, stopIso: back!.lullFrom, back: true };
      // A record the split resumed, split off again while armed: the arm moves
      // on to the next record, so what the lull changed in this one is put
      // back now, as going back would. Only if the lull left it no counts.
      const resumedAs = this.splitOnRamp?.resumedAs;
      if (resumedAs?.serviceKey === outgoing.serviceKey) this.restoreAfterGoBack(outgoing, resumedAs, this.splitOnRamp!.lullFrom);
      await this.saveClosed(outgoing);
      if (gen !== this.generation) return; // forgotten while we waited
      this.publishClosed(outgoing);
    }

    // A copy whose save failed is newer than anything the store has for it.
    const held = this.unsaved.get(key);
    const existing = held ?? (await this.store.get(key));
    if (gen !== this.generation) return; // forgotten while we waited
    // Checked again after: resumeRecord awaits too, and for SPL it is the
    // expensive one — it reads the whole raw archive to rebuild. A delete
    // landing during that rebuild would otherwise be undone by the record it
    // produces, which is exactly what forget() exists to prevent.
    const resumed = existing ? await this.resumeRecord(existing) : null;
    if (gen !== this.generation) return;
    // A held copy or stored record forgotten meanwhile does not bump the
    // generation (see forget), so it is checked here. This tick is dropped and
    // the next one reads the store again: a delete then starts afresh, and an
    // edit resumes the edited record. Starting afresh here instead wrote an
    // empty record over an edit. The outgoing record is already closed, saved
    // and published, so dropping `current` loses nothing, and the airing is put
    // back so the next tick does not take this one's opener as inherited.
    // Asked of `forgotten`, not of `unsaved`: a retry that saves a held copy
    // meanwhile takes it out of `unsaved` too.
    // Going back with nothing to resume would create the stopped service's key
    // with the next occurrence's identity: dropped the same way.
    if (this.forgotten.has(key) || (goingBack && !resumed)) {
      console.log(`[${this.label}] ${scrub(key)} was changed in History while it was being resumed; read again on the next tick`);
      this.cancelPersist();
      this.current = null;
      this.currentKey = null;
      this.lastAiring = priorAiring;
      return;
    }
    // What the armed go-back knows of the record opening now, and only of it
    // (the one a go-back would leave): created, or as it was stored when
    // resumed. So a record deleted in History and opened again is not
    // restored from its deleted copy.
    const arm = this.splitOnRamp && this.splitOnRamp.key !== key ? this.splitOnRamp : null;
    if (arm) {
      delete arm.createdKey;
      delete arm.resumedAs;
    }
    if (resumed) {
      // As stored, before reopening: a go-back puts back what the lull changes.
      if (arm) arm.resumedAs = { ...resumed };
      this.unsaved.delete(key); // open again: saved by the debounced persist from here
      this.current = resumed;
      this.current.endedAt = null; // reopened
      // Saved now rather than on the debounce: the store hands out copies, so
      // until this lands History lists the record as it was closed.
      this.persistNow(this.current);
    } else {
      this.current = this.createRecord(
        {
          serviceKey: key,
          serviceTypeId,
          serviceTypeName: st.serviceTypeName ?? null,
          planId,
          planTitle: st.planTitle,
          seriesTitle: st.planSeriesTitle ?? null,
          serviceDate: date,
          serviceTimeId: serviceTimeId ?? null,
          serviceTimeStartsAt: live.serviceTimeStartsAt,
          startedAt: new Date().toISOString(),
        },
        live,
      );
    }
    if (!resumed && arm) arm.createdKey = key;
    this.currentKey = key;
    this.loggedServiceTimeChange = null; // the next transition out of THIS record is news again
    this.loggedSkippedOpener = null;
    this.inheritedAiring = priorAiring;
    this.captureOpeningItem(live);
    this.onRecordEstablished();

    // What the outgoing record took after its service stopped belongs to this
    // one (attendance's arrival counts while it held the stopped service, see
    // takeAfterStop); going back, what the record left took belongs to the
    // service it goes back to. The outgoing record is saved and published
    // again without them, unless History deleted or edited it meanwhile.
    if (!moveFrom || !this.current) return;
    const outgoing = moveFrom.outgoing;
    const moved = this.takeAfterStop(outgoing, this.current, moveFrom.stopIso, moveFrom.back === true);
    if (moved) this.schedulePersist();
    // A record the split resumed, going back: what the lull changed in it
    // beyond its counts is the stopped service's too. Asked even when nothing
    // moved (no counts were taken in the lull), since the lull still reopened it.
    const resumedAs = moveFrom.back && back?.resumedAs?.serviceKey === outgoing.serviceKey ? back.resumedAs : null;
    const restored = resumedAs != null && this.restoreAfterGoBack(outgoing, resumedAs, moveFrom.stopIso);
    if (!moved && !restored) return;
    // A ramp record the split itself created, emptied by going back, is no
    // service and nobody's data: dropped rather than left as an empty row.
    if (moved && moveFrom.back && back?.createdKey === outgoing.serviceKey && this.isEmptyRecord(outgoing)) {
      if (await this.dropEmptyRamp(outgoing)) return;
    }
    await this.saveClosed(outgoing);
    if (!this.forgotten.has(outgoing.serviceKey)) this.publishClosed(outgoing);
  }

  /**
   * Going back, put back in a record the split resumed what the lull changed
   * beyond its counts, from `before` (the record as it was stored), once the
   * lull's counts have left it (from `lullFrom` on). Answers whether it changed
   * the record. Only attendance records anything on the ramp.
   */
  protected restoreAfterGoBack(_record: T, _before: T, _lullFrom: string): boolean {
    return false;
  }

  /** Tell open History pages a record this recorder deleted is gone (see
   *  dropEmptyRamp). */
  protected publishRemoved(_record: T): void {}

  /** Does this record hold nothing it recorded? Only attendance can say so. */
  protected isEmptyRecord(_record: T): boolean {
    return false;
  }

  /**
   * Remove a ramp record the split created and going back emptied. Answers
   * whether it is gone; when the delete fails it is kept (saved, empty) and
   * that is logged, since a closed empty record is harmless.
   */
  private async dropEmptyRamp(record: T): Promise<boolean> {
    if (this.forgotten.has(record.serviceKey)) return true; // History removed it already
    this.unsaved.delete(record.serviceKey);
    try {
      await this.store.delete(record.serviceKey);
    } catch (err) {
      console.error(
        `[service-recorder] ${this.label}: could not remove the emptied ${scrub(record.serviceKey)} (${scrubError(err)}); kept as an empty closed record`,
      );
      return false;
    }
    this.publishRemoved(record);
    console.log(
      `[service-recorder] ${this.label}: ${scrub(record.serviceKey)} held only the counts it gave back, so it is removed rather than kept as an empty record`,
    );
    return true;
  }

  /**
   * Move into `into` what `from` recorded after its service stopped at
   * `stopIso`, when the split that closed `from` came later than the stop (or,
   * going back, what `from` took from where the lull began). Answers whether it
   * moved anything. Only attendance records anything there.
   */
  protected takeAfterStop(_from: T, _into: T, _stopIso: string, _back = false): boolean {
    return false;
  }
}

/** An item-shaped record's entries, as ItemRecorder needs to see them. */
interface SequencedItem extends RecordedItem {
  sequence: number;
}

/**
 * The two recorders that keep one entry per plan item run: SPL and the timeline.
 *
 * They had the same tick, character for character: the gate, the gap, the
 * establish, the reopen after a lull, the close on leaving the service, the
 * sequence seed and the close of the outgoing item. What differs is what a tick
 * records, and how an item closes, which is the same closer the boot-time close
 * in reconcile-records.ts uses for that kind of record.
 */
export abstract class ItemRecorder<T extends ServiceRecord & { items: SequencedItem[] }> extends ServiceRecorder<T> {
  /** The item on air at the last recorded tick; its entry is closed when it changes. */
  protected lastItemId: string | null = null;
  protected nextSequence = 0;

  /** Close these entries at `endIso`. */
  protected abstract closeItems(items: T["items"][number][], endIso: string): void;

  /** Record one tick of a running service into the open record. */
  protected abstract recordTick(live: LiveItemTick, record: T): void;

  /**
   * May this tick be recorded? Two rules from live-service-gate.ts, not one:
   * serviceRunning (on an item, and not parked past SERVICE END) and
   * shouldRecordLive (the latch, then the start window). The `currentItemId`
   * test is serviceRunning's own; repeated so the type narrows.
   */
  protected recordsLiveItem(live: PcoLiveDTO): live is LiveItemTick {
    return !!live.currentItemId && serviceRunning(live) && shouldRecordLive(live, this.getOpenRecord() != null);
  }

  /**
   * The occurrence this tick is recorded against (liveOccurrence's segment of
   * the key), asked BEFORE this recorder has seen the tick.
   *
   * For the automation engine, which hears a pco:live broadcast before the
   * live-poller hands the same snapshot to the recorders. Reading the record as
   * it stood would answer a tick late: the 9am's record is still open on the
   * tick the 11am's opening item goes live, so a once-per-service cue on that
   * item would be suppressed as already run. So this asks placeTick, which is
   * the decision ensureRecord acts on, and answers with the occurrence the tick
   * will land in:
   *
   *   - a tick this recorder will record into the record it holds (the same
   *     key, a key held through an overrun, or PCO with no plan selected): that
   *     record's occurrence, however far the live id has rolled on
   *   - a tick it will not record (the mode dropped, SERVICE END passed): the
   *     open record's occurrence, since this is the tick that closes it
   *   - anything else: the tick's own
   *
   * Agreeing with the recorder includes its limits: an item that goes live early
   * for the next service, more than SERVICE_GAP_MS before its start, within
   * SERVICE_GAP_MS of the previous service stopping (or the airing it stopped on
   * coming back), reopens that record (see shouldHoldThroughServiceTimeChange),
   * and this answers that record's occurrence too. docs/automation.md says so.
   */
  occurrenceFor(live: PcoLiveDTO): string {
    const current = this.current;
    if (current) {
      if (this.recordsLiveItem(live)) {
        const gapSinceLive = this.lastLiveAt === 0 ? Infinity : Date.now() - this.lastLiveAt;
        if (this.placeTick(live, gapSinceLive).kind !== "new") return recordOccurrence(current);
      } else if (current.endedAt == null) {
        return recordOccurrence(current);
      }
    }
    return liveOccurrence(live);
  }

  /** Called by the live-poller after each pco:live broadcast. */
  async onLiveTick(live: PcoLiveDTO | null): Promise<void> {
    if (!live || this.busy) return;
    this.busy = true;
    try {
      if (this.recordsLiveItem(live)) {
        await this.ensureRecord(live, this.noteLiveTick(true));
        if (!this.current) return;
        if (this.current.endedAt) this.current.endedAt = null; // resumed after a lull
        this.recordTick(live, this.current);
      } else if (await this.closeIfOpen()) {
        this.lastItemId = null;
      }
    } finally {
      this.busy = false;
    }
  }

  protected override onRecordEstablished(): void {
    // Continue the sequence of the record as resumed, not as stored: SPL's
    // rebuild can hold items the stored copy never got, and seeding from the
    // short list would reissue sequences already in use.
    this.nextSequence = (this.current?.items ?? []).reduce((m, it) => Math.max(m, it.sequence), -1) + 1;
    this.lastItemId = null; // re-detect the live item on the next tick
  }

  /**
   * Has the item on air changed since the last recorded tick? When it has, the
   * outgoing entry is closed and `lastItemId` moves on; what a recorder does
   * about the incoming one is its own.
   */
  protected advanceItem(live: LiveItemTick): boolean {
    if (live.currentItemId === this.lastItemId) return false;
    this.finalizePrevItem();
    this.lastItemId = live.currentItemId;
    return true;
  }

  /**
   * Close the outgoing item (lastItemId). The LAST entry for the id — the run
   * that was actually on air. `find` would close an earlier run of the same
   * item and leave the live one open forever.
   */
  protected finalizePrevItem(): void {
    if (!this.current || !this.lastItemId) return;
    const prev = lastItemEntry(this.current.items, this.lastItemId);
    if (prev && !prev.endedAt) this.closeItems([prev], new Date().toISOString());
  }

  /** Close every open item, then let the base stamp the record's end once —
   *  one clock read for both. */
  protected override finalizeRecord(iso = new Date().toISOString()): void {
    if (this.current) this.closeItems(this.current.items, iso);
    super.finalizeRecord(iso);
  }
}

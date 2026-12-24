// Records building-wide attendance and occupancy trends per service occurrence. See attendance-phase.ts for phases.

import { ATTENDANCE_REMOVED_CHANNEL } from "../types/history.js";
import type { AttendanceSample, LiveReadFor, PcoLiveDTO, ServiceAttendance } from "../types/stage.js";
import { isReadFor } from "../types/live.js";
import { broadcast } from "./broadcaster.js";
import { announceRemoved } from "./history-removed.js";
import { scrub } from "./scrub.js";
import { sampleArchive } from "./archive/sample-archive.js";
import { attendanceStore } from "./attendance-store.js";
import { settingsStore, DEFAULT_TAPER_WINDOW } from "./settings-store.js";
import { sensourceService } from "./sensource-service.js";
import { stageController } from "./stage-controller.js";
import { classifyPhase, inTaper, type Phase } from "./attendance-phase.js";
import { serviceRunning } from "./live-service-gate.js";
import { ServiceRecorder, tickedWithinGap, type NewRecordContext, type RecorderStore } from "./service-recorder.js";

/** Minimum gap between recorded trend points (attendance changes slowly). */
const SAMPLE_INTERVAL_MS = 30_000;
/** Max cadence for pushing the (O(n)) live record to trend viewers between samples. */
const LIVE_BROADCAST_MS = 5_000;

class AttendanceRecorder extends ServiceRecorder<ServiceAttendance> {
  protected readonly label = "attendance-recorder";
  protected readonly store: RecorderStore<ServiceAttendance> = attendanceStore;
  protected readonly persistDebounceMs = 4000;

  private lastSampleAt = 0;
  // Ramp/taper windows (ms), refreshed from settings each tick — see the Advanced tab.
  private preMs = DEFAULT_TAPER_WINDOW.preMin * 60_000;
  private postMs = DEFAULT_TAPER_WINDOW.postMin * 60_000;
  private lastBroadcastAt = 0;
  /** The last tick that reached an open record, ramp ticks included. The ramp
   *  samples an open record with no running tick, which lastLiveAt alone misses. */
  private lastRecordTickAt = 0;
  // Set by resumeRecord when the record it resumes had closed: ensureRecord
  // clears that end before onLiveTick can see it. Read once per tick.
  private resumedClosed = false;
  /** The record adoptEditedForTaper took back, and when its taper stops (epoch
   *  ms): the end it had when the edit began, however the edit moved the record's end. */
  private adopted: { record: ServiceAttendance; untilMs: number } | null = null;

  protected createRecord(ctx: NewRecordContext): ServiceAttendance {
    return {
      ...ctx,
      serviceStartedAt: null,
      endedAt: null,
      samples: [],
      attendanceBaseline: null,
      totalAttendance: 0,
      peakAttendance: 0,
      peakOccupancy: 0,
      minOccupancy: null,
      lastAttendance: 0,
      lastOccupancy: 0,
    };
  }

  /** Told by ensureRecord's split and closeIfOpen — see publishClosed's doc on the base class. */
  protected override publishClosed(record: ServiceAttendance): void {
    broadcast("attendance:history", record);
  }

  /** Told by dropEmptyRamp once the emptied ramp record is deleted. */
  protected override publishRemoved(record: ServiceAttendance): void {
    announceRemoved(ATTENDANCE_REMOVED_CHANNEL, record.serviceKey);
  }

  protected override async resumeRecord(existing: ServiceAttendance): Promise<ServiceAttendance> {
    this.resumedClosed = existing.endedAt != null;
    return existing;
  }

  protected override onRecordEstablished(): void {
    this.lastSampleAt = 0; // sample immediately on the next tick
    // ...and make sure there is something fresh TO sample. Until now this
    // recorder became a demand source silently, so SenSource only sped up at
    // the end of whatever idle poll was already pending — leaving the first
    // points of the pre-service arrival ramp up to a minute old, which is the
    // steepest part of the curve and the part an operator is watching.
    sensourceService.pollNowIfIdle();
  }

  protected override isEmptyRecord(record: ServiceAttendance): boolean {
    return record.samples.length === 0;
  }

  /**
   * The arrival-ramp counts taken after the outgoing service stopped: while it
   * held the stopped record in case the service came back (see
   * shouldHoldThroughServiceTimeChange), the room filling was the next
   * service's. Re-based on the incoming record's own baseline, which is the
   * first of them when it has none, as its other samples are. Going back to a
   * stopped service, the ramp record's counts return to it the same way.
   *
   * Moved into a record joined without aligning (attendanceUnaligned) all the
   * same: its baseline is the frame this box's own counts are in, and the live
   * sampler writes the next reading into it by that baseline anyway. Never
   * moved OUT of one: its baseline does not describe every sample in it, and
   * going back moves every arrival count it holds, another machine's included.
   */
  protected override takeAfterStop(from: ServiceAttendance, into: ServiceAttendance, stopIso: string, back = false): boolean {
    const stopMs = Date.parse(stopIso);
    const moving = from.samples.filter((x) => x.phase === "pre" && Date.parse(x.t) >= stopMs);
    // Going back, a record the split resumed keeps the counts it held before
    // the lull began: they are its own, and stay where they are.
    const kept = back ? from.samples.filter((x) => x.phase === "pre" && Date.parse(x.t) < stopMs).length : 0;
    if (kept > 0) {
      console.log(
        `[attendance-recorder] ${scrub(kept)} arrival count(s) ${scrub(from.serviceKey)} held from before ${scrub(into.serviceKey)} was stopped stay there: they are its own`,
      );
    }

    if (moving.length === 0) return false;
    if (from.attendanceUnaligned) {
      console.log(
        `[attendance-recorder] ${scrub(moving.length)} count(s) left in ${scrub(from.serviceKey)}, not moved to ${scrub(into.serviceKey)}: it holds attendance joined without aligning (an archive import or a History merge), so no one baseline re-bases them`,
      );
      return false;
    }
    const fromBase = from.attendanceBaseline ?? 0;
    const rawOf = (x: AttendanceSample) => x.attendance + fromBase;
    // A record that already holds samples with no baseline holds raw counts:
    // its frame is 0, so the moved counts join it as raw counts too.
    into.attendanceBaseline ??= into.samples.length ? 0 : rawOf(moving[0]!);
    const base = into.attendanceBaseline;
    from.samples = from.samples.filter((x) => !moving.includes(x));
    if (from.samples.length === 0) from.attendanceBaseline = null; // nothing left counted from it
    into.samples = [...moving.map((x) => ({ ...x, attendance: Math.max(0, rawOf(x) - base) })), ...into.samples].sort(
      (a, b) => Date.parse(a.t) - Date.parse(b.t),
    );
    // Two calls, not one with a ternary: the log-injection scan reads each
    // call's argument and cannot follow a ternary.
    if (back) {
      console.log(
        `[attendance-recorder] ${scrub(moving.length)} count(s) taken while ${scrub(into.serviceKey)} was stopped went back to it from ${scrub(from.serviceKey)}`,
      );
    } else {
      console.log(
        `[attendance-recorder] ${scrub(moving.length)} arrival count(s) taken after ${scrub(from.serviceKey)} stopped belong to ${scrub(into.serviceKey)}; moved there`,
      );
    }
    return true;
  }

  /**
   * A next-service record the split resumed keeps the end it was closed at and
   * the day's total of its own last reading: the lull's readings moved both on,
   * and going back says the lull was the stopped service's. Only once the
   * lull's counts have left it: in a record that keeps them (one joined without
   * aligning, see takeAfterStop) the end and total stay theirs. A record
   * stored open keeps the end going back gave it, never written back open.
   */
  protected override restoreAfterGoBack(record: ServiceAttendance, before: ServiceAttendance, lullFrom: string): boolean {
    const lullMs = Date.parse(lullFrom);
    if (record.samples.some((sample) => Date.parse(sample.t) >= lullMs)) return false;
    const endedAt = before.endedAt ?? record.endedAt;
    if (record.endedAt === endedAt && record.totalAttendance === before.totalAttendance) return false;
    record.endedAt = endedAt;
    record.totalAttendance = before.totalAttendance;
    return true;
  }

  /** The base's rule, or an open record a tick has reached within the gap:
   *  the arrival ramp is recorded before anything runs. */
  override isRecording(serviceKey: string): boolean {
    if (super.isRecording(serviceKey)) return true;
    if (this.currentKey !== serviceKey || !this.getOpenRecord()) return false;
    return tickedWithinGap(this.lastRecordTickAt, Date.now());
  }

  /** What (if anything) to sample this tick — see attendance-phase.ts. */
  private classify(live: PcoLiveDTO): Phase | null {
    return classifyPhase(live, {
      hasOpenRecord: this.getOpenRecord() != null,
      endedAt: this.current?.endedAt ?? null,
      heldServiceStartedAt: this.current?.serviceStartedAt ?? null,
      preMs: this.preMs,
      postMs: this.postMsFor(this.current),
    });
  }

  /** The taper window of the record held: the setting, cut short at the end an adopted record's taper had. */
  private postMsFor(record: ServiceAttendance | null): number {
    if (!record?.endedAt || this.adopted?.record !== record) return this.postMs;
    return this.postMsUntil(record.endedAt, this.adopted.untilMs);
  }

  /** The taper window of a record that ended at `endedAt`, cut short at `untilMs`. */
  private postMsUntil(endedAt: string, untilMs: number): number {
    return Math.min(this.postMs, untilMs - Date.parse(endedAt));
  }

  /**
   * Does this recorder still want fresh people counts?
   *
   * Exactly the window in which onLiveTick calls sensourceService.getLatest()
   * and keeps the answer: while a record is open, and on through the
   * post-service taper, which is a record that HAS an end but is still being
   * sampled as the room empties.
   */
  isSampling(): boolean {
    if (!this.current) return false;
    return !this.current.endedAt || this.taper() !== null;
  }

  /** Whole minutes (rounded up) of its taper this service has left, or null when
   *  it is not the record in its taper. */
  taperMinutesLeft(serviceKey: string): number | null {
    const t = this.taper();
    if (!t || t.serviceKey !== serviceKey) return null;
    return Math.max(1, Math.ceil((Date.parse(t.until) - Date.now()) / 60_000));
  }

  /**
   * The post-service taper in progress, if any: which service, when it ended,
   * and when the count stops sampling it (ISO). Read from the same fields as
   * isSampling, so the two cannot disagree.
   */
  taper(): { serviceKey: string; endedAt: string; until: string } | null {
    const c = this.current;
    const post = this.postMsFor(c);
    if (!c?.endedAt || !inTaper(c.endedAt, post)) return null;
    return { serviceKey: c.serviceKey, endedAt: c.endedAt, until: new Date(Date.parse(c.endedAt) + post).toISOString() };
  }

  /**
   * Take back a record a History edit has finished with, so the rest of its
   * taper is sampled into it. The edit released this recorder's copy first
   * (forget), so a stale copy could not save over it; `record` is read from the
   * store after the edit's last write, so it carries the edit, and every later
   * edit releases it again.
   *
   * `until` is when the taper stopped, as the edit found it (ISO): sampling
   * ends there, or sooner when the edit moved the record's end earlier. A later
   * end does not extend it. Taken only while the recorder holds nothing: a
   * record held now is a service running again or the next one's ramp. A
   * synchronous call, so the caller reads the record and adopts it with no
   * await between.
   */
  adoptEditedForTaper(record: ServiceAttendance, until: string): "resumed" | "holding" | "taper-over" {
    if (this.current) return "holding";
    const untilMs = Date.parse(until);
    if (!record.endedAt || !inTaper(record.endedAt, this.postMsUntil(record.endedAt, untilMs))) return "taper-over";
    this.current = record;
    this.currentKey = record.serviceKey;
    this.adopted = { record, untilMs };
    return "resumed";
  }

  /** Called by the live-poller after each read, with the plan it was read for. */
  async onLiveTick(live: PcoLiveDTO | null, readFor: LiveReadFor): Promise<void> {
    if (!live || this.busy) return;
    this.busy = true;
    try {
      // Refresh the ramp/taper windows from settings (cached read — cheap).
      const tw = (await settingsStore.get()).taperWindow ?? DEFAULT_TAPER_WINDOW;
      this.preMs = Math.max(0, tw.preMin) * 60_000;
      this.postMs = Math.max(0, tw.postMin) * 60_000;
      // A reading of a plan no longer followed (the operator switched after the
      // read, or while the settings were read) skips this tick, and only this
      // tick: before the close and finalize below, so it never ends the record
      // open now. Here, after the last await before ensureRecord keys the record.
      if (!isReadFor(readFor, stageController.getState())) return;

      const phase = this.classify(live);
      if (phase === null) {
        // Nothing to sample. Close any record left open (mode dropped with no end
        // header, before the cooldown branch can tag it) so it stops reading as live;
        // the next tick's cooldown check then resumes it as "post".
        await this.closeIfOpen();
        return;
      }

      // Ticks of a RUNNING service, as the SPL and timeline recorders count
      // them (see noteLiveTick). Counting the parked ticks past SERVICE END too
      // made this recorder alone hold the finished service open when the next
      // one began, and sample the next service into it. A "pre" tick in
      // preservice mode, the arrival ramp, is not counted either.
      const gapSinceLive = this.noteLiveTick(serviceRunning(live));

      // Establish the record for pre/service; "post" only ever samples into the
      // record we just ended (never spins up a new one for an emptying room).
      this.resumedClosed = false;
      if (phase === "service" || phase === "pre") await this.ensureRecord(live, readFor, gapSinceLive);
      if (!this.current) return;
      if (this.getOpenRecord()) this.lastRecordTickAt = Date.now();

      // A reopen or a close is published and saved on this tick, not with the next
      // sample: with SenSource offline no sample comes, and History kept the old
      // frame (and the file its end) until the next split.
      let changed = this.resumedClosed; // reopened by ensureRecord's resume
      if (phase === "service") {
        if (this.current.endedAt) {
          this.current.endedAt = null; // resumed after a lull/cooldown
          // The record runs again: its next taper is its own, and it is no
          // longer one an edit released. Here, after ensureRecord under the busy
          // latch, so no establish is half done: one waiting on the store needs
          // the key forgotten to drop the pre-edit copy it read.
          if (this.adopted?.record === this.current) this.unforget(this.current.serviceKey);
          this.adopted = null;
          changed = true;
        }
        if (!this.current.serviceStartedAt) {
          this.current.serviceStartedAt = new Date().toISOString();
          changed = true;
        }
      } else if (phase === "post" && !this.current.endedAt) {
        this.finalizeRecord(); // stamp the service-end boundary once
        changed = true;
      }
      if (changed) this.schedulePersist();

      const p = sensourceService.getLatest();
      if (!p.connected || p.total.attendance == null || p.total.occupancy == null) {
        if (changed) this.publish();
        return;
      }
      const rawA = p.total.attendance; // SenSource Σ-entries — a running DAILY total
      const o = p.total.occupancy;
      // Baseline on the first sample so attendance is PER-SERVICE: a second service
      // in the same plan (new serviceTimeId → new record) starts its curve at 0
      // instead of inheriting the first service's count. The raw daily total is
      // kept separately as totalAttendance.
      // A record that already holds samples with no baseline (a legacy record,
      // or one merged with one, going live again) holds raw counts: its frame
      // is 0, so the next reading lands as a raw count beside them rather than
      // stamping a baseline that would misread every one of them.
      if (this.current.attendanceBaseline == null) this.current.attendanceBaseline = this.current.samples.length ? 0 : rawA;
      const a = Math.max(0, rawA - this.current.attendanceBaseline);
      this.current.totalAttendance = rawA;

      // Archive EVERY reading, not just the 30s-gated ones the trend keeps: the
      // record below stores what the chart needs, and the point of the raw layer is
      // to outlive today's idea of what that is. The un-baselined daily total goes
      // along too, since the baseline is a decision this recorder made.
      sampleArchive.recordAttendance(
        { serviceKey: this.current.serviceKey, serviceDate: this.current.serviceDate },
        { attendance: a, occupancy: o, rawAttendance: rawA },
      );

      // Only the service proper feeds Peak/Lowest/Last — the pre-service ramp and the
      // post-service taper would otherwise drag the "floor"/"last" toward an empty room.
      if (phase === "service") {
        this.current.peakAttendance = Math.max(this.current.peakAttendance, a);
        this.current.peakOccupancy = Math.max(this.current.peakOccupancy, o);
        // Running min "floor" — null until the first reading so an empty-room
        // moment reads 0 instead of being masked by a 0 initializer (== catches
        // legacy records persisted before this field existed).
        this.current.minOccupancy = this.current.minOccupancy == null ? o : Math.min(this.current.minOccupancy, o);
        this.current.lastAttendance = a;
        this.current.lastOccupancy = o;
      }

      const now = Date.now();
      let appended = false;
      if (now - this.lastSampleAt >= SAMPLE_INTERVAL_MS) {
        const sample: AttendanceSample = { t: new Date().toISOString(), attendance: a, occupancy: o };
        if (phase !== "service") sample.phase = phase; // tag ramp/taper; in-service stays untagged
        this.current.samples.push(sample);
        this.lastSampleAt = now;
        this.schedulePersist();
        appended = true;
      }
      // The full record is O(n) and the counts move slowly, so live-trend viewers
      // don't need it 1x/sec — push on a new sample, else at most every LIVE_BROADCAST_MS.
      if (changed || appended || now - this.lastBroadcastAt >= LIVE_BROADCAST_MS) this.publish();
    } finally {
      this.busy = false;
    }
  }

  /** Push the live record to trend viewers. */
  private publish(): void {
    if (!this.current) return;
    this.lastBroadcastAt = Date.now();
    broadcast("attendance:history", this.current);
  }

}

export const attendanceRecorder = new AttendanceRecorder();

// Tell SenSource this recorder is a consumer. Without it the idle gate counts
// only browsers, so a service with no people-count display open was recorded
// from counts up to a minute stale — the trend graph drew the poll gate rather
// than the room.
sensourceService.addDemandSource(() => attendanceRecorder.isSampling());

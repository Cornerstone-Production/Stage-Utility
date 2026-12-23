// baptism-timer-service.ts — An operator stopwatch for baptism services.
//
// Two workflows (mode):
//   • "per-person": each person's testimony then baptism, in turn
//     (start → baptized → next → …).
//   • "grouped": time ALL testimonies first, then ALL baptisms — a testimony
//     section followed by a baptism section (start → next-testimony × N →
//     start-baptisms → next-baptism × N → finish).
//
// State is broadcast on "baptism:state" and persisted (so a mid-service restart
// resumes the running clock — segmentStartedAt is an absolute timestamp). Finished
// sessions are logged for review. Running elapsed is derived client-side.

import { getSystemErrorMessage, getSystemErrorName } from "node:util";

import { baptismSessionId } from "../types/stage.js";
import { inLiveItem } from "./live-service-gate.js";
import type { BaptismMode, BaptismPerson, BaptismRawEvent, BaptismSaveError, BaptismSession, BaptismState } from "../types/stage.js";
import { settingsStore } from "./settings-store.js";
import { baptismTriggersStore } from "./baptism-triggers-store.js";
import { autoStartAction } from "./baptism-autostart.js";
import { segmentElapsedMs } from "./baptism-elapsed.js";
import { currentServiceKey } from "./service-key.js";
import { broadcast } from "./broadcaster.js";
import { baptismStore } from "./baptism-store.js";
import { stageController } from "./stage-controller.js";
import { serviceTimelineRecorder } from "./service-timeline-recorder.js";
import { sampleArchive } from "./archive/sample-archive.js";
import { scrub, scrubError } from "./scrub.js";
import { cleared } from "./timers.js";
import { isReadFor, type LiveReadFor, type PcoLiveDTO } from "../types/live.js";

function idleState(mode: BaptismMode): BaptismState {
  return {
    mode,
    phase: "idle",
    personNumber: 0,
    baptismIndex: 0,
    armed: false,
    segmentStartedAt: null,
    sessionStartedAt: null,
    finishedAt: null,
    finishedFrom: null,
    people: [],
    pendingTestimonyMs: null,
    serviceTitle: null,
    serviceTypeId: null,
    planId: null,
    saveErrors: [],
  };
}

function personCompleteDetail(p: Pick<BaptismPerson, "testimonyMs" | "baptizeMs">): string {
  return `t=${p.testimonyMs} b=${p.baptizeMs}`;
}

function upsertSaveError(list: readonly BaptismSaveError[], entry: BaptismSaveError): BaptismSaveError[] {
  const i = list.findIndex((e) => e.sessionId === entry.sessionId);
  if (i === -1) return [...list, entry];
  const next = [...list];
  next[i] = entry;
  return next;
}

/**
 * BaptismState reaches every LAN screen and a write error's message names the data path:
 * show only Node's errno table text. Both lookups throw on anything but a negative safe
 * integer, and this runs in a rejection handler.
 */
function saveFailureReason(err: unknown): string {
  const errno = (err as { errno?: unknown } | null | undefined)?.errno;
  if (typeof errno === "number" && Number.isSafeInteger(errno) && errno < 0) {
    const name = getSystemErrorName(errno);
    const description = getSystemErrorMessage(errno);
    // An errno Node does not know reads "Unknown system error <n>" for both.
    return name === description ? description : `${name}: ${description}`;
  }
  return "an unexpected error; the log has the details";
}

class BaptismTimerService {
  private state: BaptismState = idleState("per-person");
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  /** The debounced save last failed; cleared when one lands. */
  private persistFailing = false;
  /** Bumped by flush(), which saves now: a debounced save that fails after it is not retried. */
  private flushes = 0;

  /** Resume a persisted in-progress session on startup (tolerating older records
   *  that predate mode/baptismIndex). */
  async init(): Promise<void> {
    const [saved, settings] = await Promise.all([baptismStore.loadCurrent(), settingsStore.get()]);
    const fallback = settings.baptismDefaultMode === "per-person" ? "per-person" : "grouped";
    this.state = saved ? { ...idleState(fallback), ...saved } : idleState(fallback);
  }

  getState(): BaptismState {
    return this.state;
  }

  /** A session on this service was started and not finished (nor reset). A
   *  finished one is idle, though Undo can reopen it. */
  sessionOpenFor(serviceKey: string): boolean {
    return this.state.phase !== "idle" && this.state.serviceKey === serviceKey;
  }

  /**
   * A History merge moved service `from` onto `to`. The session the timer holds
   * for `from`, running or finished and still undoable, and each failed save
   * naming it follow: the session finishes under the service that now has its
   * raw rows, and Rebuild from raw is offered for that one. Saved at once; a
   * failed save is tried again on the timer's own delay, and thrown: after the
   * move, never before it. True when anything moved.
   */
  async moveService(from: string, to: string): Promise<boolean> {
    const s = this.state;
    const errors = s.saveErrors ?? [];
    if (from === to || (s.serviceKey !== from && !errors.some((e) => e.serviceKey === from))) return false;
    this.state = {
      ...s,
      serviceKey: s.serviceKey === from ? to : s.serviceKey,
      saveErrors: errors.map((e) => (e.serviceKey === from ? { ...e, serviceKey: to } : e)),
    };
    this.commit();
    console.log(`[baptism] a History merge moved the timer's session from ${scrub(from)} to ${scrub(to)}`);
    await this.flush().catch((err: unknown) => {
      this.schedulePersist();
      throw err;
    });
    return true;
  }

  /** finalize() broadcasts before addSession settles; flush so a reload on that push sees the session. */
  async listSessions(): Promise<BaptismSession[]> {
    await baptismStore.flush();
    return baptismStore.listSessions();
  }

  async deleteSession(id: string): Promise<boolean> {
    return baptismStore.deleteSession(id);
  }

  /** Last item auto-start finished with; an ignored action is left off so the next tick retries after the operator fixes the mode. */
  private lastAutoItemId: string | null = null;
  /** Last item warned about being ignored: once per item, not per poll. */
  private lastWarnedItemId: string | null = null;

  /** The live plan item from the last onLiveTick, so a button press can record which song the room was on. */
  private liveItem: { id: string; title: string } | null = null;

  /** "No service open" is logged once per session; reset in start(). */
  private warnedNoService = false;

  private elapsedMs(): number {
    return segmentElapsedMs(this.state);
  }

  /**
   * Start the current segment's clock: never armed, never paused, timing from this instant.
   * `accumMs` is required: a resumed segment passes what it banked, and a new one says `startSegment(0)`.
   */
  private startSegment(accumMs: number): Pick<BaptismState, "armed" | "segmentStartedAt" | "segmentAccumMs"> {
    return { armed: false, segmentStartedAt: new Date().toISOString(), segmentAccumMs: accumMs };
  }

  /**
   * Drive the timer from the running plan, so a producer advancing PCO is not also
   * clicking start here at the same moment.
   *
   * Deliberately only moves forward — idle → testimonies, testimonies → baptisms.
   * See baptism-autostart.ts for why it can never interrupt a session underway.
   * `autoStartedFrom` records what did it, so the operator can see the timer did
   * not start itself out of nowhere and can reset if it was wrong.
   */
  async onLiveTick(live: PcoLiveDTO, readFor: LiveReadFor): Promise<void> {
    // A reading of a plan no longer followed (the operator switched after the
    // read): this tick is skipped, the live item it remembers included.
    if (!isReadFor(readFor, stageController.getState())) return;
    if (!inLiveItem(live)) {
      this.liveItem = null;
      return;
    }
    this.liveItem = { id: live.currentItemId, title: live.label ?? "" };
    if (live.currentItemId === this.lastAutoItemId) return; // only on a change

    const [settings, triggers] = await Promise.all([
      settingsStore.get(),
      baptismTriggersStore.get(readFor.planId),
    ]);
    // Again after those reads: a session started now is named for the plan
    // followed, and must be the plan whose item started it.
    if (!isReadFor(readFor, stageController.getState())) return;
    const action = autoStartAction({
      itemId: live.currentItemId,
      itemTitle: live.label,
      phase: this.state.phase,
      triggers,
      auto: settings.baptismAutoStart ?? null,
    });
    if (action === null) {
      // Nothing to do for this item -- the ordinary case -- so it is settled
      // and does not need re-reading on every subsequent tick it stays live.
      this.lastAutoItemId = live.currentItemId;
      return;
    }

    // startBaptisms() returns early unless the mode is grouped: compare phases so a transition that never happened is not reported.
    const before = this.state.phase;
    if (action === "start-testimonies") this.start();
    else this.startBaptisms();

    if (this.state.phase === before) {
      // An ignored action is not recorded, so the next tick retries after the operator fixes the mode.
      if (this.lastWarnedItemId !== live.currentItemId) {
        this.lastWarnedItemId = live.currentItemId;
        console.warn(
          `[baptism] auto-start: "${scrub(live.label ?? live.currentItemId)}" is bound to the ` +
            `${action === "start-baptisms" ? "baptisms" : "testimonies"} but the timer is in ` +
            `${this.state.mode} mode and stayed in "${before}" — ignored`,
        );
      }
      return;
    }

    this.lastAutoItemId = live.currentItemId;
    // startBaptisms arms, it does not start a clock: do not say a clock is running.
    console.log(
      action === "start-testimonies"
        ? `[baptism] auto-start: started testimonies from "${scrub(live.label ?? "")}"`
        : `[baptism] auto-start: armed baptisms from "${scrub(live.label ?? "")}" — no clock runs until the first press`,
    );
    this.state = { ...this.state, autoStartedFrom: live.label ?? null };
    this.commit();
  }

  /** Stop the clock, banking what it has run. Idempotent — pausing a paused timer
   *  must not bank the same stretch twice. */
  pause(): BaptismState {
    if (this.state.phase === "idle" || !this.state.segmentStartedAt) return this.state;
    if (this.state.armed) return this.state; // nothing is running to bank
    this.state = { ...this.state, segmentAccumMs: this.elapsedMs(), segmentStartedAt: null };
    this.emitRaw("pause", this.state.segmentAccumMs ?? 0);
    return this.commit();
  }

  /** Start it again from what was banked, not from zero. */
  resume(): BaptismState {
    if (this.state.phase === "idle" || this.state.segmentStartedAt) return this.state;
    // armed ends via advance(), not here.
    if (this.state.armed) return this.state;
    // Counts on from what was banked.
    this.state = { ...this.state, ...this.startSegment(this.state.segmentAccumMs ?? 0) };
    this.emitRaw("resume", this.state.segmentAccumMs ?? 0);
    return this.commit();
  }

  /**
   * Write the current state now and cancel commit()'s pending write (it saves up to 800ms
   * after a press, so a stop inside that window lost the press). Rejects when the write fails.
   */
  async flush(): Promise<void> {
    this.persistTimer = cleared(this.persistTimer);
    this.flushes += 1; // a debounced save still out does not retry past this
    await baptismStore.saveCurrent(this.state);
  }

  private commit(): BaptismState {
    broadcast("baptism:state", this.state);
    this.schedulePersist();
    return this.state;
  }

  /** Save the state 800ms after a press. A failed save is tried again on the
   *  same delay, said once per streak of failures and once when one lands. */
  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      const flushes = this.flushes;
      void baptismStore.saveCurrent(this.state).then(
        () => {
          if (!this.persistFailing) return;
          this.persistFailing = false;
          console.log("[baptism-timer] saved the timer state after failed writes");
        },
        (err) => {
          if (!this.persistFailing) console.error("[baptism-timer] persist failed, trying again:", scrubError(err));
          this.persistFailing = true;
          if (flushes === this.flushes) this.schedulePersist();
        },
      );
    }, 800);
  }

  /**
   * Append this action to the raw layer, gated on an open service (no key, no row).
   * Never throws: losing a row beats failing a press mid-service. `at` is the same string
   * stamped into sessionStartedAt/finishedAt, which the session id derives from.
   */
  private emitRaw(event: BaptismRawEvent, segmentMs: number, detail = "", at?: string): void {
    try {
      const record = serviceTimelineRecorder.getCurrent();
      if (!record || record.endedAt != null) {
        if (!this.warnedNoService) {
          this.warnedNoService = true;
          console.warn("[baptism] raw: no service open, session not archived");
        }
        return;
      }
      sampleArchive.recordBaptism(
        { serviceKey: record.serviceKey, serviceDate: record.serviceDate },
        {
          event,
          mode: this.state.mode,
          phase: this.state.phase,
          personNumber: this.state.personNumber,
          baptismIndex: this.state.baptismIndex,
          segmentMs,
          itemId: this.liveItem?.id ?? null,
          item: this.liveItem?.title ?? null,
          detail,
        },
        at,
      );
    } catch (err) {
      console.error("[baptism] raw: emit failed:", event, scrubError(err));
    }
  }

  /** Switch workflow — only allowed while idle. Preserves nothing else but
   *  failed saves, which only that session's own successful save, Reset, or
   *  the operator's Dismiss may clear (see BaptismState.saveErrors). */
  setMode(mode: BaptismMode): BaptismState {
    if (mode !== "per-person" && mode !== "grouped") return this.state;
    if (this.state.phase !== "idle") return this.state;
    this.state = {
      ...idleState(mode),
      saveErrors: this.state.saveErrors ?? [],
    };
    return this.commit();
  }

  /** Begin a fresh session — person 1's testimony. Snapshots the active PCO
   *  service/plan so the session can be named + cross-linked to Service History. */
  start(): BaptismState {
    if (this.state.phase !== "idle") return this.state;
    this.warnedNoService = false; // a new session gets its own one-time "no service" warning
    const now = new Date().toISOString();
    const st = stageController.getState();
    this.state = {
      ...idleState(this.state.mode),
      phase: "testimony",
      personNumber: 1,
      ...this.startSegment(0),
      sessionStartedAt: now,
      serviceTitle: st.planTitle ?? null,
      serviceTypeId: st.serviceTypeId ?? null,
      planId: st.planId ?? null,
      // Which occurrence this is, not just which plan — two services on one day
      // share a plan, so a plan id cannot tell the 9am from the 11am. Taken from
      // the service the timeline recorder currently has open, so a baptism agrees
      // with the timing and attendance recorded alongside it, including when an
      // overrunning service rolls PCO's current service time forward.
      serviceKey: currentServiceKey(),
      // Any earlier sessions' failed saves, not yet resolved. A plan item
      // going live calls this with nobody at the screen; see
      // BaptismState.saveErrors.
      saveErrors: this.state.saveErrors ?? [],
    };
    // No manual/auto provenance here: at this point in start(), this.state.
    // autoStartedFrom is always whatever idleState() left it as (unset) —
    // onLiveTick sets it in a SEPARATE assignment + commit() only after start()
    // has already returned, so reading it here would read "manual" for both a
    // button press and a PCO auto-start, every time. That is worse than no
    // value: the whole point of this row is to report only what happened. The
    // `[baptism] auto-start:` log line already records which one it was.
    this.emitRaw("start", 0, "", now);
    return this.commit();
  }

  /** PER-PERSON: testimony → baptism for the current person. */
  baptized(): BaptismState {
    if (this.state.mode !== "per-person" || this.state.phase !== "testimony") return this.state;
    this.state = { ...this.state, phase: "baptism", pendingTestimonyMs: this.elapsedMs(), ...this.startSegment(0) };
    this.emitRaw("testimony-end", this.state.pendingTestimonyMs ?? 0);
    return this.commit();
  }

  /** GROUPED: end the testimony section and ARM the baptisms. The currently-timing
   *  testimony is finalized as the last person; no baptism clock starts until the
   *  first press. See BaptismState.armed. */
  startBaptisms(): BaptismState {
    if (this.state.mode !== "grouped" || this.state.phase !== "testimony") return this.state;
    const people = [...this.state.people, { testimonyMs: this.elapsedMs(), baptizeMs: 0 }];
    this.state = {
      ...this.state,
      phase: "baptism",
      people,
      baptismIndex: 0,
      armed: true,
      segmentStartedAt: null,
      segmentAccumMs: 0,
    };
    // The last testimony is folded into `people` with no next() press, so carry its testimonyMs as this row's segmentMs.
    this.emitRaw("baptisms-armed", people[people.length - 1]!.testimonyMs);
    return this.commit();
  }

  /** "First person in": start the person waiting at `baptismIndex`, banking nothing and closing nobody. Shared by advance() and next(). */
  private beginFirstPerson(): BaptismState {
    this.state = { ...this.state, ...this.startSegment(0) };
    this.emitRaw("baptisms-start", 0);
    return this.commit();
  }

  /**
   * The phase-aware primary press: one action that is always safe for a caller that does not
   * track phase (Companion, an automation). The panel routes through it only while armed.
   */
  advance(): BaptismState {
    if (this.state.phase === "idle") return this.start();
    if (this.state.armed) return this.beginFirstPerson();
    if (this.state.phase === "testimony") {
      return this.state.mode === "grouped" ? this.next() : this.baptized();
    }
    return this.next();
  }

  /** Side-effect-free mirror of advance() for automation's simulate mode; shares hasGroupedBaptismTarget() with next() so a dry run agrees with a real press. */
  advanceWouldChange(): boolean {
    const s = this.state;
    if (s.phase === "idle") return true;
    if (s.armed) return true;
    if (s.phase === "testimony") return true;
    if (s.mode === "per-person") return true;
    return this.hasGroupedBaptismTarget();
  }

  /** grouped/baptism steps forward only if someone is waiting at baptismIndex. */
  private hasGroupedBaptismTarget(): boolean {
    return this.state.phase === "baptism" && this.state.people.length > 0;
  }

  /** Step forward one action, by mode and phase:
   *   per-person/baptism  → finish this person, start the next testimony
   *   grouped/testimony   → finish this testimony, start the next testimony
   *   grouped/baptism     → finish this baptism, baptize the next person (auto-finishes after the last).
   *  advance() is the phase-aware entry point. */
  next(): BaptismState {
    if (this.state.mode === "per-person") {
      if (this.state.phase !== "baptism") return this.state;
      const person: BaptismPerson = { testimonyMs: this.state.pendingTestimonyMs ?? 0, baptizeMs: this.elapsedMs() };
      // Emit before personNumber advances, so the row names the person just baptized.
      this.emitRaw("person-complete", person.baptizeMs, personCompleteDetail(person));
      this.state = { ...this.state, phase: "testimony", people: [...this.state.people, person], personNumber: this.state.personNumber + 1, pendingTestimonyMs: null, ...this.startSegment(0) };
      return this.commit();
    }
    // grouped
    if (this.state.phase === "testimony") {
      const person: BaptismPerson = { testimonyMs: this.elapsedMs(), baptizeMs: 0 };
      // Emit before personNumber advances.
      this.emitRaw("testimony-end", person.testimonyMs);
      this.state = { ...this.state, people: [...this.state.people, person], personNumber: this.state.personNumber + 1, ...this.startSegment(0) };
      return this.commit();
    }
    if (this.hasGroupedBaptismTarget()) {
      // armed: start the waiting person, close nobody (/api/baptism/next is reachable while armed,
      // e.g. Companion's Next).
      if (this.state.armed) return this.beginFirstPerson();

      const people = this.state.people.map((p, i) => (i === this.state.baptismIndex ? { ...p, baptizeMs: this.elapsedMs() } : p));
      const justBaptized = people[this.state.baptismIndex]!;
      // Emit before baptismIndex advances (or finalize() resets): in grouped mode personNumber is the
      // testimony counter, so replays key on baptismIndex.
      this.emitRaw("person-complete", justBaptized.baptizeMs, personCompleteDetail(justBaptized));
      if (this.state.baptismIndex + 1 < people.length) {
        this.state = { ...this.state, people, baptismIndex: this.state.baptismIndex + 1, ...this.startSegment(0) };
        return this.commit();
      }
      // last person baptized → close the session.
      return this.finalize(people);
    }
    // The restored-record shape hasGroupedBaptismTarget() guards (nobody at baptismIndex): log it so the press is not silent.
    if (this.state.phase === "baptism") {
      console.log(`[baptism] next: ignored, the restored session has nobody at baptismIndex ${this.state.baptismIndex}`);
    }
    return this.state;
  }

  /** Close the in-progress person/segment, freeze the session, and log it. The only way a per-person
   *  session ends; each branch emits against the person it closed before finalize() resets anything. */
  finish(): BaptismState {
    if (this.state.phase === "idle") return this.state;
    let people = [...this.state.people];
    if (this.state.mode === "per-person") {
      if (this.state.phase === "baptism") {
        const person: BaptismPerson = { testimonyMs: this.state.pendingTestimonyMs ?? 0, baptizeMs: this.elapsedMs() };
        people.push(person);
        this.emitRaw("person-complete", person.baptizeMs, personCompleteDetail(person));
      } else if (this.state.phase === "testimony") {
        const person: BaptismPerson = { testimonyMs: this.elapsedMs(), baptizeMs: 0 };
        people.push(person);
        this.emitRaw("testimony-end", person.testimonyMs);
      }
    } else if (this.state.phase === "testimony") {
      const person: BaptismPerson = { testimonyMs: this.elapsedMs(), baptizeMs: 0 };
      people.push(person);
      this.emitRaw("testimony-end", person.testimonyMs);
    } else if (this.state.phase === "baptism" && people.length > 0) {
      // With an empty people list there is nobody to close: skipping leaves the session unchanged, like next().
      const justBaptized: BaptismPerson = { ...people[this.state.baptismIndex]!, baptizeMs: this.elapsedMs() };
      people = people.map((p, i) => (i === this.state.baptismIndex ? justBaptized : p));
      // Not armed: Finish right after arming closes a person who never ran a clock, so no person-complete row.
      if (!this.state.armed) {
        this.emitRaw("person-complete", justBaptized.baptizeMs, personCompleteDetail(justBaptized));
      }
    } else if (this.state.phase === "baptism") {
      // finalize() still archives a "finish" row; only this line names a corrupted restored session with nobody at baptismIndex.
      console.log(`[baptism] finish: closing with nobody at baptismIndex ${this.state.baptismIndex} — no person-complete row recorded`);
    }
    return this.finalize(people);
  }

  private finalize(people: BaptismPerson[]): BaptismState {
    const finishedAt = new Date().toISOString();
    // armed: false is required: a finished session restored armed reads as "Baptize person 1".
    this.state = {
      ...this.state,
      phase: "idle",
      armed: false,
      segmentStartedAt: null,
      pendingTestimonyMs: null,
      finishedAt,
      people,
      // What the reset throws away that Undo needs back (see BaptismState.finishedFrom).
      finishedFrom: this.state.armed ? "armed" : this.state.phase === "testimony" ? "testimony" : "baptism",
    };
    this.emitRaw("finish", 0, `people=${people.length}`, finishedAt);
    if (people.length > 0 && this.state.sessionStartedAt) {
      // Ids captured now: the save settles after another session may have started.
      const savedId = baptismSessionId(this.state.sessionStartedAt);
      const savedServiceKey = this.state.serviceKey ?? null;
      void baptismStore
        .addSession({
          id: savedId,
          startedAt: this.state.sessionStartedAt,
          finishedAt,
          people,
          title: this.state.serviceTitle,
          serviceTypeId: this.state.serviceTypeId,
          planId: this.state.planId,
          serviceKey: savedServiceKey,
        })
        .then(
          () => {
            // A landed save clears only its own session's entry (a re-finish after Undo keeps its id).
            const before = this.state.saveErrors ?? [];
            const after = before.filter((e) => e.sessionId !== savedId);
            if (after.length === before.length) return; // nothing of this session's was showing
            this.state = { ...this.state, saveErrors: after };
            this.commit();
          },
          (err: unknown) => {
            // The state carries the failure to the screen; it settles after Finish pushed, so it needs its own commit.
            console.error("[baptism-timer] session save failed:", scrubError(err));
            this.state = {
              ...this.state,
              saveErrors: upsertSaveError(this.state.saveErrors ?? [], {
                sessionId: savedId,
                serviceKey: savedServiceKey,
                reason: saveFailureReason(err),
              }),
            };
            this.commit();
          },
        );
    }
    return this.commit();
  }

  /** Predicates behind undo()'s chain, shared with undoWouldChange() so the simulate mode asks the same question. */
  private canUndoPerPersonBaptism(): boolean {
    return this.state.mode === "per-person" && this.state.phase === "baptism";
  }

  private hasTestimonyToUndo(): boolean {
    return this.state.phase === "testimony" && this.state.people.length > 0;
  }

  private hasFinishedSessionToUndo(): boolean {
    return this.state.phase === "idle" && !!this.state.finishedAt && this.state.people.length > 0;
  }

  private canUndoGroupedMidBaptism(): boolean {
    return this.state.mode === "grouped" && this.state.phase === "baptism" && this.state.baptismIndex > 0;
  }

  /** baptismIndex 0 has somewhere to go only if someone is in `people` (a restored record may have none). */
  private canUndoGroupedFirstBaptism(): boolean {
    return (
      this.state.mode === "grouped" &&
      this.state.phase === "baptism" &&
      this.state.baptismIndex === 0 &&
      this.state.people.length > 0
    );
  }

  /** Step back one action. Every branch but two resumes a real clock (startSegment()); the two
   *  exceptions return to armed with no clock, since a restored clock would time person 1 from the
   *  Undo press. Undoing a Finish returns to where it was pressed (BaptismState.finishedFrom). */
  undo(): BaptismState {
    const s = this.state;
    if (s.mode === "per-person") {
      if (this.canUndoPerPersonBaptism()) {
        // per-person baptism: resume the testimony from pendingTestimonyMs, or an early Baptized press discards it.
        this.state = { ...s, phase: "testimony", pendingTestimonyMs: null, ...this.startSegment(s.pendingTestimonyMs ?? 0) };
      } else if (this.hasTestimonyToUndo()) {
        const people = [...s.people];
        const last = people.pop()!;
        this.state = { ...s, phase: "baptism", people, personNumber: Math.max(1, s.personNumber - 1), pendingTestimonyMs: last.testimonyMs, ...this.startSegment(0) };
      } else if (this.hasFinishedSessionToUndo()) {
        // finished: reopen the segment Finish closed (finishedFrom), not an assumed baptism.
        const people = [...s.people];
        const last = people.pop()!;
        if (s.finishedFrom === "testimony") {
          this.state = { ...s, phase: "testimony", people, personNumber: people.length + 1, pendingTestimonyMs: null, ...this.startSegment(last.testimonyMs), finishedAt: null, finishedFrom: null };
        } else {
          this.state = { ...s, phase: "baptism", people, personNumber: people.length + 1, pendingTestimonyMs: last.testimonyMs, ...this.startSegment(0), finishedAt: null, finishedFrom: null };
        }
      } else return s;
    } else {
      // grouped
      if (this.hasTestimonyToUndo()) {
        // Resume the popped testimony from its banked time, not zero.
        const people = [...s.people];
        const last = people.pop()!;
        this.state = { ...s, people, personNumber: Math.max(1, s.personNumber - 1), ...this.startSegment(last.testimonyMs) };
      } else if (this.canUndoGroupedMidBaptism()) {
        const idx = s.baptismIndex - 1;
        const people = s.people.map((p, i) => (i === idx ? { ...p, baptizeMs: 0 } : p));
        this.state = { ...s, people, baptismIndex: idx, ...this.startSegment(0) };
      } else if (this.canUndoGroupedFirstBaptism()) {
        // people.length > 0: a restored per-person record has an empty list, and the pop would throw.
        if (!s.armed) {
          // first baptism, not armed: back to armed, person 1's time was the mis-tap; `people` untouched.
          this.state = { ...s, armed: true, segmentStartedAt: null, segmentAccumMs: 0 };
        } else {
          // first baptism, armed: un-fold the arming's person and resume their testimony from its banked time,
          // or a re-arm folds them twice.
          const people = [...s.people];
          const folded = people.pop()!;
          this.state = { ...s, phase: "testimony", people, personNumber: people.length + 1, ...this.startSegment(folded.testimonyMs) };
        }
      } else if (this.hasFinishedSessionToUndo()) {
        // finished: reopen where Finish was pressed (finishedFrom).
        if (s.finishedFrom === "armed") {
          // Nobody had stepped in: back to armed.
          this.state = { ...s, phase: "baptism", baptismIndex: 0, armed: true, segmentStartedAt: null, segmentAccumMs: 0, finishedAt: null, finishedFrom: null };
        } else if (s.finishedFrom === "testimony") {
          // Finish closed the testimony section: pop it and resume from what it banked.
          const people = [...s.people];
          const last = people.pop()!;
          this.state = { ...s, phase: "testimony", people, personNumber: people.length + 1, ...this.startSegment(last.testimonyMs), finishedAt: null, finishedFrom: null };
        } else {
          // A baptism, re-timed from zero. Clamped: a damaged record must not point past people.
          const idx = Math.min(Math.max(0, s.baptismIndex), s.people.length - 1);
          const people = s.people.map((p, i) => (i === idx ? { ...p, baptizeMs: 0 } : p));
          this.state = { ...s, phase: "baptism", people, baptismIndex: idx, ...this.startSegment(0), finishedAt: null, finishedFrom: null };
        }
      } else if (s.phase === "baptism" && s.baptismIndex === 0) {
        // The restored-record shape (empty people), named apart from an ordinary "nothing to undo".
        console.log("[baptism] undo: ignored, the restored session has nobody at baptismIndex 0");
        return s;
      } else return s;
    }
    this.emitRaw("undo", 0, `from ${s.phase}`);
    return this.commit();
  }

  /** Side-effect-free mirror of undo()'s success conditions, built from the same predicates. */
  undoWouldChange(): boolean {
    return (
      this.canUndoPerPersonBaptism() ||
      this.hasTestimonyToUndo() ||
      this.hasFinishedSessionToUndo() ||
      this.canUndoGroupedMidBaptism() ||
      this.canUndoGroupedFirstBaptism()
    );
  }

  /** The operator dismissed the failed-save note: clears every entry, writes no raw row. The log names each reason. */
  dismissSaveError(): BaptismState {
    if (!this.state.saveErrors?.length) return this.state;
    console.log(
      `[baptism-timer] save failure dismissed: ${this.state.saveErrors.map((e) => e.reason).join("; ")}`,
    );
    this.state = { ...this.state, saveErrors: [] };
    return this.commit();
  }

  /**
   * A rebuild put these ids into the store: clear the failed-save entries they name.
   * `restoredIds` is mergeRebuilt's write-time addedIds plus updatedIds; an id the cap turned away stays.
   */
  clearRestoredSaveErrors(restoredIds: ReadonlySet<string>): void {
    const before = this.state.saveErrors ?? [];
    if (!before.length || restoredIds.size === 0) return;
    const cleared = before.filter((e) => restoredIds.has(e.sessionId));
    if (!cleared.length) return;
    console.log(
      `[baptism] rebuild restored ${cleared.map((e) => e.sessionId).join(", ")} — save-failure note cleared`,
    );
    this.state = { ...this.state, saveErrors: before.filter((e) => !restoredIds.has(e.sessionId)) };
    this.commit();
  }

  /** Clear everything back to idle (keeps the chosen mode). */
  reset(): BaptismState {
    this.state = idleState(this.state.mode);
    this.emitRaw("reset", 0);
    return this.commit();
  }
}

export const baptismTimerService = new BaptismTimerService();

// A lane read that would not wait for a merge or an import holding the folder
// (GET /api/baptism/lane) showed it without the presses held back. When they
// are written, the same push a press makes has the Baptisms tab read it again.
sampleArchive.onHeldRowsWritten((ctx, base) => {
  const state = baptismTimerService.getState();
  if (base === "baptism" && state.serviceKey === ctx.serviceKey) broadcast("baptism:state", state);
});

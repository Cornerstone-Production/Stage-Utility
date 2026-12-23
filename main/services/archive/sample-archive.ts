// sample-archive.ts — the raw layer's front door.
//
// The record methods are called on the live tick: they never block or throw,
// no serviceKey means a no-op, writes queue on the appender's chain, and a
// failure is logged there. Closing a service waits for those writes; see
// closeService. A merge or an import that rewrites a service's folder holds it
// (withHold): rows recorded meanwhile wait in memory and are written when it
// lets go. See docs/data-archive.md.

import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { BaptismRawFields } from "../../types/stage.js";
import { errnoCode, errorMessage } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";
import { armTimeout, cleared } from "../timers.js";
import { atomicWrite } from "../write-queue.js";
import { archiveRoot, serviceDirName, serviceDirPath } from "./archive-paths.js";
import { readArchiveRows, rolledFiles, rowsByTime, type ArchiveRow } from "./archive-rows.js";
import { CsvAppender, MAX_ROLL } from "./csv-appender.js";
import { encodeRow } from "../csv.js";

export interface ServiceCtx {
  serviceKey: string;
  serviceDate: string;
}

/** What a `kind=item` event row knows about the plan item that went live: an
 *  identity (titles are not unique) and a planned length. */
export interface EventItemFields {
  itemId: string;
  plannedLengthSec: number | null;
  /** Whether PCO placed the item above the plan's SERVICE START header. */
  preService: boolean | null;
}

const MANIFEST_VERSION = 1;

/** Every source a merge must move. Exported for archive-sources.test.ts: a
 *  source missing here is one a history merge leaves behind. */
export const ARCHIVE_SOURCES = ["spl", "attendance", "events", "baptism"] as const;

interface ServiceEntry {
  ctx: ServiceCtx;
  dir: string;
  appenders: Map<string, CsvAppender>;
}

type Cell = string | number | null;

/** A row recorded while its folder was held. `seq` is the order it was recorded in. */
interface ParkedRow {
  seq: number;
  ctx: ServiceCtx;
  base: string;
  headers: string[];
  row: Cell[];
  at: number;
  /** The service it was recorded for, when a merge sends it into another (`ctx`). */
  recordedFor?: ServiceCtx;
}

/**
 * How far a merge or an import has got, which decides what a row recorded for
 * a folder it holds may do:
 *
 * - `open`: it is reading, or between files. Nothing of it is on disk that a
 *   released row could race, so it can be stopped here and its rows written.
 * - `writing`: it is replacing a file it read, or removing a folder. A row
 *   written now could be replaced by the pending rename or deleted with the
 *   folder, so rows wait, however many.
 * - `through`: the merge's files are in place. Rows are written at once, a
 *   merged-away service's into the folder it was merged into.
 */
type HoldPhase = "open" | "writing" | "through";

/** One merge or import, shared by every folder it holds and by a withHold nested in it. */
interface HoldOp {
  phase: HoldPhase;
  /** What the operator is told if it is stopped (see HoldStoppedError). */
  stoppedMessage: string;
  /** Set once it was stopped: its folders are let go and it may write nothing more. */
  stopped: HoldStoppedError | null;
  /** Rejects with `stopped`, so the caller hears at once even when the work itself is stuck on the disk. */
  stop: Promise<never>;
  rejectStop: (err: HoldStoppedError) => void;
  /** Its deadline passed while it was writing: stop at the next `open` (endWrite). */
  stopWanted: boolean;
  /** Fires at its deadline (withHold's `startBy`); null when it has none. */
  deadline: NodeJS.Timeout | null;
  /** While `writing`: the file being replaced, or the merged-away folder being removed and where its rows belong. Read on the way out (settleForExit). */
  replacing: string | null;
  removing: { folder: string; into: ServiceCtx } | null;
  /** The outermost withHold has returned. */
  done: boolean;
  /** Resolves when it lets rows through (letThrough), so a flush waiting on it stops waiting. */
  through: Promise<void>;
  goThrough: () => void;
}

/** One folder a merge or an import is working on. */
interface Hold {
  folder: string;
  op: HoldOp;
  /** How many withHold calls hold it: a merge holds the folders it hands mergeInto, which holds them again. */
  count: number;
  parked: ParkedRow[];
  /** Where the parked rows go instead: the target of a merge that removed this folder. */
  movedTo: ServiceCtx | null;
  released: Promise<void>;
  release: () => void;
  /** Says every warnAfterMs that it is still held. */
  timer: NodeJS.Timeout | null;
  /** When it was taken. */
  since: number;
}

/**
 * A merge or an import that did not begin writing by its deadline (holdLimits),
 * so it stopped before it had written anything it could not stand behind, and
 * the rows recorded meanwhile were written. 503: the server could not do it
 * now, which is not the caller's mistake.
 */
export class HoldStoppedError extends Error {
  readonly status = 503;
  constructor(message: string) {
    super(message);
    this.name = "HoldStoppedError";
  }
}

/** What a stopped merge says to the operator, and the [archive] line with it. */
export const MERGE_STOPPED =
  "The merge was stopped: the disk was too slow to answer, and the merge could not start in time. " +
  "Nothing was changed and nothing recorded was lost; try again.";

/**
 * Bounds on a hold. Exported so a test runs the real path with small numbers.
 *
 * A recording outranks an edit. While a merge or an import holds a service's
 * folder, what that service records waits in memory, so work that has not
 * begun writing by its deadline is taken as stuck on a disk that is not
 * answering: it stops, nothing of it written, and the rows are written. Once
 * it is replacing a file it cannot stop; no row is dropped, however many wait,
 * and a line says how many every warnAfterMs until it ends.
 *
 * - queueWaitMs: how long a merge may wait behind other History edits. Longer,
 *   and it is refused before it starts (HISTORY_BUSY, 409), nothing touched.
 * - mergeStartMs: from when a merge reaches the front of that queue to its
 *   first write. Longer, and it stops (MERGE_STOPPED, 503). With queueWaitMs,
 *   13 s at worst, under the browser's 15 s give-up (REQUEST_TIMEOUT_MS in
 *   renderer/lib/api.ts), so the operator reads why. A merge of two 12-hour
 *   services takes about 0.3 s on an SSD and an estimated 2 to 4 s on a
 *   Raspberry Pi's SD card, of which the part before the first write is about half.
 * - importServiceMs: from when an import takes one service's folder. Checked
 *   between that service's files, so files already written stay written. About
 *   ten times the slowest healthy service estimated on an SD card (a 12-hour
 *   service, 5 to 7 s); the browser waits 300 s for the whole import.
 */
export const holdLimits = { queueWaitMs: 5_000, mergeStartMs: 8_000, importServiceMs: 60_000, warnAfterMs: 30_000 };

/** How long the way out waits, per step, for rows to land (settleForExit). */
export const exitLimits = { waitMs: 3_000 };

/**
 * Where a folder settleForExit could not let go writes until the process
 * exits: the work holding it will not finish, and what it has in flight may
 * still land. Into the merge's target, for a folder being removed; beside the
 * file being replaced, for one whose rename is pending.
 */
type ExitRedirect = { into: ServiceCtx } | { beside: Beside };

/** Rows written beside a file being replaced, one new file per source and column set. */
interface Beside {
  dir: string;
  /** The file the pending rename replaces: never written. */
  busy: string | null;
  /** The file chosen for each `base` and header, so later rows append to it. */
  files: Map<string, string>;
  chain: Promise<void>;
  failure: string | null;
}

/** The merge or import whose work is running here, so a withHold nested in it joins it. */
const opInHand = new AsyncLocalStorage<HoldOp>();

class SampleArchive {
  private services = new Map<string, ServiceEntry>();
  /** Keyed by folder name (serviceDirName), not serviceKey: a folder is what a merge or an import rewrites. */
  private holds = new Map<string, Hold>();
  private seq = 0;
  private heldRowsWritten = new Set<(ctx: ServiceCtx, base: string) => void>();
  private exitRedirects = new Map<string, ExitRedirect>();

  /** The open service's writers, or null when nothing is recording. */
  private entry(ctx: ServiceCtx): ServiceEntry | null {
    if (!ctx.serviceKey) return null;
    let e = this.services.get(ctx.serviceKey);
    if (!e) {
      e = { ctx, dir: serviceDirPath(ctx.serviceKey, ctx.serviceDate), appenders: new Map() };
      this.services.set(ctx.serviceKey, e);
    }
    return e;
  }

  private appender(e: ServiceEntry, base: string): CsvAppender {
    let a = e.appenders.get(base);
    if (!a) {
      a = new CsvAppender(e.dir, base);
      e.appenders.set(base, a);
    }
    return a;
  }

  /**
   * One wide row per tick — every metric on one line.
   *
   * A row per metric per tick is four times the bytes for the same information and
   * does not pivot directly. Keys are sorted so a meter reporting the same metrics
   * in a different order does not look like a changed column set and roll the file.
   */
  recordSpl(ctx: ServiceCtx, itemId: string, itemTitle: string, metrics: Record<string, number>): void {
    const keys = Object.keys(metrics).sort();
    this.submit(
      ctx,
      "spl",
      ["at", "itemId", "item", ...keys],
      [new Date().toISOString(), itemId, itemTitle, ...keys.map((k) => metrics[k])],
    );
  }

  recordAttendance(ctx: ServiceCtx, fields: Record<string, number | null>): void {
    const keys = Object.keys(fields).sort();
    this.submit(
      ctx,
      "attendance",
      ["at", ...keys],
      [new Date().toISOString(), ...keys.map((k) => fields[k])],
    );
  }

  /**
   * Sparse state changes: a plan item going live, an automation rule firing.
   *
   * The column set is FIXED: two header shapes would roll the file on every
   * alternation, a new file each time. An automation row writes empty cells
   * where a `kind=item` row carries identity (see rebuildTimelineRecord).
   */
  recordEvent(ctx: ServiceCtx, source: string, kind: string, detail: string, item?: EventItemFields): void {
    this.submit(
      ctx,
      "events",
      ["at", "source", "kind", "detail", "itemId", "plannedLengthSec", "preService"],
      [
        new Date().toISOString(),
        source,
        kind,
        detail,
        item?.itemId ?? "",
        item?.plannedLengthSec ?? "",
        item?.preService == null ? "" : String(item.preService),
      ],
    );
  }

  /**
   * One row per operator action on the baptism timer. Fixed column set, as
   * recordEvent. APPEND ONLY: an undo is a new `undo` row, so a replay can
   * reproduce any intermediate state. `item` names the plan item live at the
   * time, so the plan lane can be redrawn from raw.
   *
   * `at` may be passed so the row carries the caller's exact stamp (rebuilt
   * session ids must match the store's; see baptism-timer-service.ts's emitRaw).
   */
  recordBaptism(ctx: ServiceCtx, fields: BaptismRawFields, at: string = new Date().toISOString()): void {
    this.submit(
      ctx,
      "baptism",
      ["at", "event", "mode", "phase", "personNumber", "baptismIndex", "segmentMs", "itemId", "item", "detail"],
      [
        at,
        fields.event,
        fields.mode,
        fields.phase,
        fields.personNumber,
        fields.baptismIndex,
        Math.max(0, Math.round(fields.segmentMs)),
        fields.itemId ?? "",
        fields.item ?? "",
        fields.detail,
      ],
    );
  }

  /**
   * The one path every recorded row takes. Onto the appender's chain, or, while
   * a merge or an import holds the folder, into memory until it lets go.
   */
  private submit(ctx: ServiceCtx, base: string, headers: string[], row: Cell[], seq = this.seq++, at = Date.now()): void {
    if (!ctx.serviceKey) return;
    const folder = serviceDirName(ctx.serviceKey, ctx.serviceDate);
    const exit = this.exitRedirects.get(folder);
    if (exit) {
      if ("into" in exit) this.submit(exit.into, base, headers, row, seq, at);
      else this.writeBeside(exit.beside, [{ seq, ctx, base, headers, row, at }]);
      return;
    }
    const hold = this.holds.get(folder);
    if (!hold) {
      void this.appender(this.entry(ctx)!, base).append(headers, row);
      return;
    }
    if (hold.op.phase === "through") {
      const into = hold.movedTo ?? ctx;
      void this.appender(this.entry(into)!, base).append(headers, row);
      return;
    }
    hold.parked.push({ seq, ctx, base, headers, row, at });
  }

  /**
   * Run `fn` with these folders held. Rows recorded for them meanwhile wait in
   * memory; when `fn` settles, however it settles, they go onto the appenders
   * in the order they were recorded, before any row recorded after. Writers
   * already open on a held folder are let finish and released first, so a file
   * `fn` rewrites is reopened by path rather than appended to under a stale
   * header.
   *
   * A recording outranks the work: if `startBy` (a Date.now() time) passes
   * while the work is `open` (see HoldPhase), it is stopped, whether or not
   * anything was recorded. Its folders are let go, their rows written, and this
   * rejects with a HoldStoppedError carrying `stoppedMessage`, at once, even
   * when `fn` is stuck on the disk; `fn` writes nothing after (beginWrite and a
   * nested withHold throw). If it passes while the work is `writing`, the work
   * stops at its next endWrite. No `startBy`, no deadline.
   *
   * Holds do not exclude each other: two operations on one folder are
   * serialised by their caller (history-edit's queue). A withHold inside `fn`
   * joins this one, so mergeInto can hold what a merge already holds.
   */
  async withHold<T>(folders: string[], fn: () => Promise<T>, opts: { stoppedMessage?: string; startBy?: number } = {}): Promise<T> {
    const held = [...new Set(folders)].sort();
    const parent = opInHand.getStore();
    if (parent?.stopped) throw parent.stopped;
    if (parent && !parent.done) {
      const joined = held.map((folder) => this.hold(folder, parent));
      try {
        return await fn();
      } finally {
        this.release(joined);
      }
    }
    let rejectStop!: (err: HoldStoppedError) => void;
    const stop = new Promise<never>((_, reject) => (rejectStop = reject));
    let goThrough!: () => void;
    const through = new Promise<void>((resolve) => (goThrough = resolve));
    const op: HoldOp = {
      phase: "open",
      stoppedMessage: opts.stoppedMessage ?? MERGE_STOPPED,
      stopped: null,
      stop,
      rejectStop,
      stopWanted: false,
      deadline: null,
      replacing: null,
      removing: null,
      done: false,
      through,
      goThrough,
    };
    const holds = held.map((folder) => this.hold(folder, op));
    if (opts.startBy !== undefined) op.deadline = armTimeout(() => this.deadlinePassed(op), opts.startBy - Date.now());
    const work = opInHand.run(op, async () => {
      const open = [...this.services.values()].filter((e) => held.includes(path.basename(e.dir)));
      await Promise.all(open.map((e) => this.closeService(e.ctx.serviceKey)));
      if (op.stopped) throw op.stopped;
      return fn();
    });
    // Once stopped, the caller has its answer; `fn` may still be waiting on the
    // disk. What it ends with is said here, unless it is the stop itself.
    work.catch((err: unknown) => {
      if (op.stopped && err !== op.stopped) {
        console.error(`[archive] a merge or import that was stopped then failed: ${scrubCause(errorMessage(err))}`);
      }
    });
    try {
      return await Promise.race([work, stop]);
    } finally {
      op.done = true;
      op.deadline = cleared(op.deadline);
      this.release(holds);
    }
  }

  /** Not begun writing by its deadline: stop now, or, mid-file, at the next endWrite. */
  private deadlinePassed(op: HoldOp): void {
    op.deadline = null;
    if (op.done || op.stopped) return;
    if (op.phase === "open") this.stopOp(op, null);
    else if (op.phase === "writing") op.stopWanted = true;
  }

  /**
   * The work in hand is about to replace a file it read, or remove a folder.
   * From here until endWrite (or for a merge, letThrough) its folders cannot be
   * let go early. Throws if it was stopped. Synchronous, and called right
   * before the write, so a stop cannot land between the check and the write.
   */
  beginWrite(file: string): void {
    const op = this.heldOp();
    op.phase = "writing";
    op.replacing = file;
  }

  /** As beginWrite, for a merge about to remove the folder it merged away into `into`. */
  beginRemove(folder: string, into: ServiceCtx): void {
    const op = this.heldOp();
    op.phase = "writing";
    op.replacing = null;
    op.removing = { folder, into };
  }

  /** The file is in place: the work is between files again, and stops now if its deadline passed meanwhile. */
  endWrite(): void {
    const op = this.heldOp();
    if (op.phase !== "writing") return;
    op.phase = "open";
    op.replacing = null;
    if (op.stopWanted) this.stopOp(op, null);
  }

  /**
   * A merge's files are in place: write what waited, in the order it was
   * recorded, and from now on every row at once, a merged-away service's into
   * the folder it was merged into. Throws if the merge was stopped.
   */
  letThrough(): void {
    const op = this.heldOp();
    op.phase = "through";
    const mine = [...this.holds.values()].filter((h) => h.op === op);
    const drained = mine.flatMap((h) => h.parked.splice(0).map((p) => (h.movedTo ? { ...p, ctx: h.movedTo, recordedFor: p.ctx } : p)));
    this.writeHeld(drained);
    op.goThrough();
  }

  /** The merge or import this code runs inside, unless it was stopped. */
  private heldOp(): HoldOp {
    const op = opInHand.getStore();
    if (!op) throw new Error("not inside withHold");
    if (op.stopped) throw op.stopped;
    return op;
  }

  /** Stop the work: let go of every folder it holds now and write their rows. */
  private stopOp(op: HoldOp, folder: string | null): void {
    if (op.stopped) return;
    op.stopped = new HoldStoppedError(op.stoppedMessage);
    const mine = [...this.holds.values()].filter((h) => h.op === op);
    const waiting = mine.reduce((n, h) => n + h.parked.length, 0);
    console.warn(
      `[archive] ${scrub(folder ?? mine.map((h) => h.folder).join(", "))}: ${scrub(waiting)} row(s) recorded while a merge or import held it ` +
        `are written now. ${scrub(op.stoppedMessage)}`,
    );
    for (const h of mine) h.count = 1;
    this.release(mine);
    op.rejectStop(op.stopped);
  }

  private hold(folder: string, op: HoldOp): Hold {
    const existing = this.holds.get(folder);
    if (existing) {
      existing.count++;
      return existing;
    }
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const hold: Hold = { folder, op, count: 1, parked: [], movedTo: null, released, release, timer: null, since: Date.now() };
    // Every warnAfterMs until it is let go: a merge replacing a file on a disk
    // that is not answering cannot be stopped, and this is how /log shows it.
    const say = () => {
      console.warn(
        `[archive] ${scrub(folder)} has been held by a merge or import for ${scrub(Math.round((Date.now() - hold.since) / 1000))} s; ` +
          `${scrub(hold.parked.length)} row(s) recorded since are waiting in memory. None is dropped; they are written when it lets go.`,
      );
      hold.timer = armTimeout(say, holdLimits.warnAfterMs);
      hold.timer.unref();
    };
    hold.timer = armTimeout(say, holdLimits.warnAfterMs);
    hold.timer.unref();
    this.holds.set(folder, hold);
    return hold;
  }

  /** Let go of these holds, and write what waited for each one no longer held. No await: a row recorded after must not get ahead. */
  private release(holds: Hold[]): void {
    const drained: ParkedRow[] = [];
    const done: Hold[] = [];
    for (const hold of holds) {
      // Already let go: a stop released it early, and this is the work's own release after.
      if (this.holds.get(hold.folder) !== hold || --hold.count > 0) continue;
      this.holds.delete(hold.folder);
      hold.timer = cleared(hold.timer);
      const into = hold.movedTo;
      for (const p of hold.parked) drained.push(into ? { ...p, ctx: into, recordedFor: p.ctx } : p);
      if (hold.parked.length > 0) {
        const waited = (Date.now() - hold.parked[0]!.at) / 1000;
        console.log(
          `[archive] ${scrub(hold.folder)}: writing ${scrub(hold.parked.length)} row(s) recorded while a merge or import held it` +
            (into ? ` into ${scrub(serviceDirName(into.serviceKey, into.serviceDate))}, where they were merged` : "") +
            `, the oldest after ${scrub(waited.toFixed(1))} s.`,
        );
      }
      hold.parked = [];
      done.push(hold);
    }
    this.writeHeld(drained);
    for (const hold of done) hold.release();
  }

  /** Hand rows a hold kept back to the writers, in the order they were recorded, and say whose they were: the service written into, and the one recorded for. */
  private writeHeld(rows: ParkedRow[]): void {
    rows.sort((a, b) => a.seq - b.seq);
    for (const p of rows) this.submit(p.ctx, p.base, p.headers, p.row, p.seq, p.at);
    const said = new Set<string>();
    for (const p of rows) {
      for (const ctx of p.recordedFor ? [p.ctx, p.recordedFor] : [p.ctx]) {
        const key = `${ctx.serviceKey}\n${p.base}`;
        if (said.has(key)) continue;
        said.add(key);
        for (const fn of this.heldRowsWritten) fn(ctx, p.base);
      }
    }
  }

  /** Whether a merge or an import is working on this service's folder now. */
  isHeld(ctx: ServiceCtx): boolean {
    return this.holds.has(serviceDirName(ctx.serviceKey, ctx.serviceDate));
  }

  /**
   * Call `fn` each time rows a hold kept back are handed to the writers, once
   * per service and source. A read that would not wait for the hold (see
   * flushWithin) showed the folder without them; its owner pushes again here.
   */
  onHeldRowsWritten(fn: (ctx: ServiceCtx, base: string) => void): () => void {
    this.heldRowsWritten.add(fn);
    return () => this.heldRowsWritten.delete(fn);
  }

  /**
   * Settle every queued write, of one folder or of all of them, including rows
   * waiting on a hold. Readers await this first: appends are queued, not
   * awaited (GET /api/baptism/lane without it comes back a row short;
   * baptism-lane-route.test.ts fails on it). Do not remove a reader's call. A
   * page's read uses flushWithin, so a hold cannot hang it. Throws when called
   * inside withHold on a folder that withHold holds: it would wait for itself.
   */
  async flush(folder?: string): Promise<void> {
    // Inside withHold on a folder it holds, this would wait for itself.
    const op = opInHand.getStore();
    if (op && !op.done && !op.stopped) {
      const mine = [...this.holds.values()].filter((h) => h.op === op && (folder === undefined || h.folder === folder));
      if (mine.length > 0) throw new Error(`flush() inside withHold on ${mine.map((h) => h.folder).join(", ")}, which it holds, would never return`);
    }
    for (;;) {
      // A merge `through` with its raw files writes every row at once: nothing of it to wait for.
      const holds = (folder === undefined ? [...this.holds.values()] : [this.holds.get(folder)]).filter(
        (h): h is Hold => h !== undefined && h.op.phase !== "through",
      );
      if (holds.length === 0) break;
      await Promise.all(holds.map((h) => Promise.race([h.released, h.op.through])));
    }
    const waits: Promise<void>[] = [];
    for (const [f, exit] of this.exitRedirects) if ("beside" in exit && (folder === undefined || f === folder)) waits.push(exit.beside.chain);
    for (const e of this.services.values()) {
      if (folder !== undefined && path.basename(e.dir) !== folder) continue;
      for (const a of e.appenders.values()) waits.push(a.settled());
    }
    await Promise.all(waits);
  }

  /**
   * flush(folder), for a page's read: waits at most `ms`, then lets the reader
   * read what is on disk. A merge or an import holding the folder, or a disk
   * not answering, does not hang the page; rows held back are pushed to their
   * readers when they are written (onHeldRowsWritten). Resolves whether
   * everything settled.
   */
  async flushWithin(folder: string, ms: number): Promise<boolean> {
    const settled = await settles(this.flush(folder), ms);
    if (!settled) {
      console.log(
        `[archive] ${scrub(folder)}: a read waited ${scrub(ms)} ms for rows still being written` +
          (this.holds.has(folder) ? " while a merge or import holds the folder" : "") +
          ", and read what is on disk.",
      );
    }
    return settled;
  }

  /**
   * On the way out (server.ts's shutdown, exitForRestart): write every row
   * still queued or held, so a restart loses none. Waits up to
   * exitLimits.waitMs for merges and imports to let go and the writers to
   * settle. A hold still open then belongs to work that will never finish:
   *
   * - `open` or `through`: let go; its rows go to their writers.
   * - `writing`, a merge removing the folder it merged away: that folder's rows
   *   and the target's go into the target, whose files are final by then.
   * - `writing`, a file being replaced: the pending rename may still land over
   *   it, so the rows go to a new rolled file beside it (`spl.N.csv`, a name
   *   nothing is writing), which every reader reads with the rest.
   *
   * The last two stay in force until the process exits (exitRedirects): a row
   * recorded after this returns goes where the held ones went, never into the
   * file or folder the stopped work may still replace or remove.
   *
   * Says what it did on [archive] lines. Never rejects: resolves the failure,
   * or null when every row landed, for the caller to say before it exits.
   */
  async settleForExit(): Promise<string | null> {
    if (await settles(this.flush(), exitLimits.waitMs)) return null;
    const left = [...this.holds.values()];
    const sides: Hold[] = [];
    const letGo: Hold[] = [];
    for (const h of left) {
      const removing = h.op.phase === "writing" ? h.op.removing : null;
      if (h.op.phase !== "writing") letGo.push(h);
      else if (removing) {
        // Redirected now, so no row lands in its folder before the rm does.
        if (h.folder === removing.folder) {
          h.movedTo = removing.into;
          this.exitRedirects.set(h.folder, { into: removing.into });
        }
        letGo.push(h);
      } else sides.push(h);
    }
    const waiting = left.reduce((n, h) => n + h.parked.length, 0);
    console.warn(
      `[archive] on the way out: ${scrub(left.length)} folder(s) still held by a merge or import that will not finish; ` +
        `writing the ${scrub(waiting)} row(s) recorded meanwhile` +
        (sides.length > 0 ? `, those of a file being replaced into a new file beside it (${scrub(sides.map((h) => h.folder).join(", "))}).` : "."),
    );
    // The work holding them writes nothing more: a merge still reading would
    // otherwise go on to rename a file over rows let go into it here.
    for (const op of new Set(left.map((h) => h.op))) {
      if (op.stopped) continue;
      op.stopped = new HoldStoppedError("The server stopped before this finished. Run it again once it is back.");
      op.rejectStop(op.stopped);
    }
    // Off the hold first, so nothing lets these go a second time; redirected
    // before they are let go, so no row lands in between.
    for (const h of letGo) h.count = 1;
    const besides = sides.map((h) => {
      const beside: Beside = { dir: serviceDirPathOf(h.folder), busy: h.op.replacing, files: new Map(), chain: Promise.resolve(), failure: null };
      this.exitRedirects.set(h.folder, { beside });
      this.writeBeside(beside, h.parked);
      h.parked = [];
      h.count = 1;
      return beside;
    });
    this.release([...letGo, ...sides]);
    let failure: string | null = null;
    const wrote = await settles(Promise.all(besides.map((b) => b.chain)), exitLimits.waitMs);
    const refused = besides.find((b) => b.failure !== null);
    if (refused) failure = `rows held for a file being replaced could not be written: ${refused.failure}`;
    else if (!wrote) failure = `rows held for a file being replaced were still being written after ${Math.round(exitLimits.waitMs / 1000)} s`;
    if (!(await settles(this.flush(), exitLimits.waitMs))) {
      failure ??= `rows were still being written after ${Math.round(exitLimits.waitMs / 1000)} s; the disk is not answering`;
    }
    if (failure) console.error(`[archive] on the way out: ${failure}. They may be lost.`);
    return failure;
  }

  /** Queue rows onto a folder's file beside the one being replaced, in the order they were recorded. Never rejects. */
  private writeBeside(beside: Beside, rows: ParkedRow[]): void {
    if (rows.length === 0) return;
    beside.chain = beside.chain.then(() =>
      appendBeside(beside, rows).catch((err: unknown) => {
        // Said, and returned by settleForExit; a row recorded after it has
        // returned has no caller left to hear, as an appender's own failure.
        beside.failure ??= scrubCause(errorMessage(err));
        console.error(`[archive] on the way out: rows for ${scrub(path.basename(beside.dir))} could not be written beside the file being replaced: ${scrubCause(errorMessage(err))}`);
      }),
    );
  }

  /** Record what this service produced, so an importer knows what to expect.
   *  From the directory, not this process's appenders: those miss what an
   *  earlier run wrote before a restart, and a file one of them passed over. */
  async writeManifest(ctx: ServiceCtx): Promise<void> {
    const e = this.entry(ctx);
    if (!e) return;
    await this.flush(path.basename(e.dir)); // name the files that actually landed, not the ones queued
    await this.rewriteManifest(ctx, e.dir);
  }

  /**
   * Move one service's raw rows into another's, then remove the source. The
   * archive is the source of truth (a restart rebuilds from it), so merging only
   * the derived records would be undone.
   *
   * Rewrites the target's `base.csv` with its own rows and the source's, sorted
   * by time over the union header. The target's rolled files are left as they
   * are: every reader sorts by time, and a rewrite that folded them in had to
   * delete them after, and doubled every row of one it could not. Every file
   * is read before the first write. Both folders are held throughout; rows
   * recorded for the source meanwhile are written into the target. Returns rows
   * moved per source. Throws to the operator.
   */
  async mergeInto(source: ServiceCtx, target: ServiceCtx): Promise<Record<string, number>> {
    const srcDir = serviceDirPath(source.serviceKey, source.serviceDate);
    const tgtDir = serviceDirPath(target.serviceKey, target.serviceDate);
    if (srcDir === tgtDir) return {};
    const srcFolder = path.basename(srcDir);
    return this.withHold([srcFolder, path.basename(tgtDir)], async () => {
      const plan: { base: string; srcRows: ArchiveRow[]; tgtRows: ArchiveRow[] }[] = [];
      for (const base of ARCHIVE_SOURCES) {
        const srcRows = await readArchiveRows(srcDir, base);
        if (!srcRows || srcRows.length === 0) continue;
        // Every target file reads, or nothing is written; base.csv is the one it rewrites.
        const tgtRows = (await readArchiveRows(tgtDir, base, (name) => name === `${base}.csv`)) ?? [];
        plan.push({ base, srcRows, tgtRows });
      }

      const moved: Record<string, number> = {};
      for (const { base, srcRows, tgtRows } of plan) {
        const all = rowsByTime([...tgtRows, ...srcRows]);
        const header = unionHeader(all);
        await fs.mkdir(tgtDir, { recursive: true });
        const body = [encodeRow(header), ...all.map((r) => encodeRow(header.map((h) => r[h] ?? "")))].join("");
        // The last point it can stop with nothing written (see HoldPhase).
        this.beginWrite(path.join(tgtDir, `${base}.csv`));
        await atomicWrite(path.join(tgtDir, `${base}.csv`), body);
        moved[base] = srcRows.length;
      }

      this.beginRemove(srcFolder, target);
      await fs.rm(srcDir, { recursive: true, force: true });
      // Gone: what waits for it now belongs to the target, and must not recreate it.
      const src = this.holds.get(srcFolder);
      if (src) src.movedTo = target;
      await this.rewriteManifest(target, tgtDir);
      return moved;
    });
  }

  /** State a manifest from what is actually on disk. Nothing recorded leaves
   *  no directory and no manifest. */
  private async rewriteManifest(ctx: ServiceCtx, dir: string): Promise<void> {
    const files: string[] = [];
    for (const base of ARCHIVE_SOURCES) files.push(...(await rolledFiles(dir, base)));
    if (files.length === 0) return;
    await atomicWrite(
      path.join(dir, "manifest.json"),
      JSON.stringify(
        { version: MANIFEST_VERSION, serviceKey: ctx.serviceKey, serviceDate: ctx.serviceDate, files: files.sort() },
        null,
        2,
      ),
    );
  }

  /**
   * Release a finalised service's writers once every row queued on them has
   * landed. Resolves true when they were released, false when there was
   * nothing to release or `keepOpen` said the record is open again. Never
   * rejects: an append logs its own failure.
   *
   * Dropping them with a write still queued lost it from every later flush(),
   * and the next row for the service (the attendance taper writes on after SPL
   * closes) built a second writer on the same file while the first was still
   * appending. So this waits until no writer of the entry has moved, then
   * checks `keepOpen` and deletes with no await in between; a row arriving
   * after that opens a fresh writer, with the old one already quiet.
   */
  async closeService(serviceKey: string, keepOpen: () => boolean = () => false): Promise<boolean> {
    const e = this.services.get(serviceKey);
    if (!e) return false;
    for (;;) {
      const seen = [...e.appenders].map(([base, a]) => [base, a.settled()] as const);
      await Promise.all(seen.map(([, chain]) => chain));
      const quiet = e.appenders.size === seen.length && seen.every(([base, chain]) => e.appenders.get(base)?.settled() === chain);
      if (quiet) break;
    }
    // Another close, or a merge, released this entry meanwhile.
    if (this.services.get(serviceKey) !== e || keepOpen()) return false;
    this.services.delete(serviceKey);
    return true;
  }
}

/** Whether `p` settles within `ms`. */
async function settles(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | null = null;
  const late = new Promise<false>((resolve) => (timer = armTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([p.then(() => true as const), late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The folder a hold names, as a path. */
function serviceDirPathOf(folder: string): string {
  return path.join(archiveRoot(), folder);
}

/**
 * Write rows into a rolled file per source and column set beside the file
 * being replaced: the one chosen for them before, else a new `base.N.csv`, N
 * past every file there and never `busy`, the file a pending rename may still
 * replace. A new one is created exclusively, so nothing already there is touched.
 */
async function appendBeside(beside: Beside, rows: ParkedRow[]): Promise<void> {
  const { dir, busy, files } = beside;
  const groups = new Map<string, ParkedRow[]>();
  for (const r of [...rows].sort((a, b) => a.seq - b.seq)) {
    const key = `${r.base}\n${r.headers.join(",")}`;
    // Pushed, not copied per row: a hold stuck for a day parks ~100,000 rows.
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  await fs.mkdir(dir, { recursive: true });
  for (const [key, group] of groups) {
    const { base, headers } = group[0]!;
    const lines = group.map((r) => encodeRow(r.row)).join("");
    const chosen = files.get(key);
    if (chosen) {
      await fs.appendFile(path.join(dir, chosen), lines);
      continue;
    }
    const taken = new Set(await rolledFiles(dir, base));
    if (busy && path.dirname(busy) === dir) taken.add(path.basename(busy));
    for (let i = 2; ; i++) {
      const name = `${base}.${i}.csv`;
      if (taken.has(name)) continue;
      if (i > MAX_ROLL) throw new Error(`${base}: more than ${MAX_ROLL} rolled files`);
      try {
        await fs.writeFile(path.join(dir, name), encodeRow(headers) + lines, { flag: "wx" });
        files.set(key, name);
        break;
      } catch (err) {
        if (errnoCode(err) !== "EEXIST") throw err;
      }
    }
  }
}

/** Every column across the rows, `at` first, then first-seen order. */
function unionHeader(rows: ArchiveRow[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) seen.add(k);
  seen.delete("at");
  return ["at", ...seen];
}

export const sampleArchive = new SampleArchive();

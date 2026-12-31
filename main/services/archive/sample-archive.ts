// sample-archive.ts — the raw layer's front door.
//
// The record methods are called on the live tick: they never block or throw,
// no serviceKey means a no-op, writes queue on the appender's chain, and a
// failure is logged there. Closing a service waits for those writes; see
// closeService. A merge or an import that rewrites a service's folder holds it
// (withHold): rows recorded meanwhile wait in memory and are written when it
// lets go. See docs/data-archive.md.

import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { HISTORY_ANSWER_MS } from "../../types/history.js";
import type { BaptismRawFields } from "../../types/stage.js";
import { errnoCode, errorMessage, isNotFound } from "../errors.js";
import { fileExists } from "../file-exists.js";
import { parseJson } from "../parse-json.js";
import { isRecord } from "../../types/is-record.js";
import { alreadyInSentence } from "../merge-stopped-words.js";
import { Refused } from "../refused.js";
import { scrub, scrubCause } from "../scrub.js";
import { armTimeout, cleared, ioTurn, settles } from "../timers.js";
import { atomicWrite, isWriteTempName, syncDirectory } from "../write-queue.js";
import { archiveRoot, exitRowsFile, serviceDirName, serviceDirPath } from "./archive-paths.js";
import { ARCHIVE_SOURCES, filesAlreadyIn, readArchiveRows, rolledFiles, rollIndex, type ArchiveRow } from "./archive-rows.js";
import { CsvAppender, MAX_ROLL } from "./csv-appender.js";
import { markOf, mergedInto, partWayMerges, setMark, type MergeMark } from "./merge-marks.js";
import { canonicalJson } from "../canonical-json.js";
import { cellsUnder, encodeRow, parseRows } from "../csv.js";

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
  /** Kept back by a hold. Every parked row is; a row the way out redirects beside a file may not be. */
  held: boolean;
}

/** A row handed to a writer, until the write says it landed (track). */
interface InFlight {
  ctx: ServiceCtx;
  base: string;
  headers: string[];
  row: Cell[];
  held: boolean;
  /** Its write answered that it did not land, on the way out (track). */
  refused?: true;
}

/** What settleForExit counts while it runs. */
interface Leaving {
  /** Rows recorded while a merge or import held their folder, still to be written when it began or parked since. */
  held: number;
  heldWritten: number;
  heldFolders: Set<string>;
  /** Readers told of written held rows whose listener threw (writeHeld). */
  listenerFailures: number;
}

/** What the way out wrote, for its caller to say and to exit on (shutdown.ts). */
export interface ExitWrite {
  /** Rows recorded while a merge or an import held their folder, written on the way out or still to be. */
  held: number;
  /** Of those, how many the disk confirmed. */
  heldWritten: number;
  /** How many folders those rows were held in. */
  heldFolders: number;
  /** Every row handed to a writer that the disk had not confirmed when the way out stopped waiting, held or not, by folder. */
  unwritten: { folder: string; rows: number }[];
  unwrittenRows: number;
  /** What ended the wait: no row landing for writeStallMs, or writeBudgetMs in all. Null when every row landed. */
  bound: "stall" | "budget" | null;
  /** Real seconds from the start of settleForExit to its answer. */
  seconds: number;
  /** Readers told of written held rows whose listener threw meanwhile, each said on an [archive] line. */
  listenerFailures: number;
}

/** One line of exitRowsFile: a row the way out could not confirm written, its cells as the file would hold them (fileCells). */
interface KeptRow {
  serviceKey: string;
  serviceDate: string;
  base: string;
  headers: string[];
  row: string[];
  /** Its service's folder was on disk when it was kept. A folder gone by the next start was merged away or deleted, and is not made again. */
  folderExisted: boolean;
}

/** What recoverExitRows did. */
export interface ExitRowsRecovery {
  /** Rows written from the file. */
  recovered: number;
  /** Rows in the file already on disk: a write the last process did not see finish, or a recovery cut short. */
  alreadyOnDisk: number;
  /** Rows that could not be written now; the file is kept for the next start. */
  failed: number;
  /** Rows for a folder that was there when they were kept and is gone now: not written, and the file is kept aside. */
  folderGone: number;
  /** Lines that would not read; the file is kept aside under this name. */
  unreadable: number;
  keptAs: string | null;
  /** The file is there and could not be read: nothing was written, and it is left for the next start. */
  readError: string | null;
}

/**
 * How far a merge or an import has got, which decides what a row recorded for
 * a folder it holds may do:
 *
 * - `open`: it is reading, or between files. Nothing of it is on disk that a
 *   released row could race, so it can be stopped here and its rows written.
 * - `writing`: it is replacing a file, moving one in, or removing a folder. A row
 *   written now could be replaced by the pending rename or left in a folder on
 *   its way out, so rows wait, however many.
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
  /** Readers whose push for rows it held threw, as `<folder> (<source>)`: its caller's (withHold's `notTold`). */
  notTold: string[];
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

/**
 * One merge as mergeInto runs it, kept by its caller: what it has moved is known
 * even when the answer comes from the hold (a stop on the way out) and not from it.
 */
export class MergeRun {
  /** The merge is marked started (merge-marks.ts), so it is part-way until it has finished. */
  marked = false;
  /** Every file this run is to move. */
  plan: FileMove[] = [];
  constructor(
    /** An earlier run of this same merge stopped part-way. */
    readonly again = false,
    /** Source and target as a refusal names them. */
    readonly names?: readonly [string, string],
  ) {}

  /** The kinds with no file left to move once this run had moved its own, and those with one left, though others of theirs may have moved. */
  kinds(): { moved: string[]; notMoved: string[] } {
    const kinds = (files: FileMove[]) => [...new Set(files.map((f) => f.base))];
    const notMoved = kinds(this.plan.filter((f) => !f.moved));
    return { moved: kinds(this.plan).filter((k) => !notMoved.includes(k)), notMoved };
  }
}

interface FileMove {
  base: string;
  from: string;
  to: string;
  moved: boolean;
}

/** Where the files a merge brings in start: a recorder numbers its own from 1 and never gets there, so two servers' files of one name are one file. */
const FIRST_MERGED = 101;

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
 * - queueWaitMs: how long a History change, an export or an import may wait for
 *   its turn (inTurn in history-edit.ts). Longer, and it is refused before it
 *   starts (HISTORY_BUSY, 409), nothing touched. A minute under the browser's
 *   give-up, for the change itself once it starts.
 * - mergeStartMs: from when a merge reaches the front of that queue to its
 *   first write. Longer, and it stops (MERGE_STOPPED, 503). Two 12-hour services
 *   take a few ms to there on an SSD and an estimated second on a Raspberry Pi's SD
 *   card; several times that when their rows have to be compared (filesAlreadyIn).
 * - importServiceMs: from when an import takes one service's folder. Checked
 *   between that service's files, so files already written stay written. About
 *   ten times the slowest healthy service estimated on an SD card (a 12-hour
 *   service, 5 to 7 s); the browser waits 300 s for the whole import.
 */
export const holdLimits = { queueWaitMs: HISTORY_ANSWER_MS - 60_000, mergeStartMs: 8_000, importServiceMs: 60_000, warnAfterMs: 30_000 };

/**
 * Bounds on the way out (settleForExit), each named for what it waits for.
 * Exported so a test can shorten holdWaitMs; a test never shortens the write
 * waits, since they are what decides whether rows reach the disk.
 *
 * - holdWaitMs: for a merge or an import to let go of its folders, before their
 *   rows are taken from it anyway.
 * - writeStallMs: the writes are waited for while rows keep landing; this long
 *   with none landing, the disk is taken as not answering. Counted while the
 *   process runs, so a stalled event loop is not mistaken for a stalled disk.
 * - writeBudgetMs: from the start of settleForExit, however rows are landing,
 *   so the way out stays inside shutdown.ts's EXIT_BOUND_MS.
 *
 * A healthy SSD writes 60,000 held rows in about 2 s. A slow card at 2.5 s an
 * append writes three held rows in about 10 s, inside writeBudgetMs.
 */
export const exitLimits = { holdWaitMs: 3_000, writeStallMs: 5_000, writeBudgetMs: 12_000 };

/** How often the way out checks whether rows are still landing. */
const EXIT_TICK_MS = 250;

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
  /** Every row handed to a writer that has not landed: what the way out reports, and keeps (see track). */
  private inFlight = new Set<InFlight>();
  /** Rows landed since start: the way out's sign that the disk is answering. */
  private landings = 0;
  /** Rows handed to a writer whose write has not answered yet (track). */
  private unanswered = 0;
  /** Resolves when `unanswered` next reaches 0 (drainForExit). */
  private allAnswered: { promise: Promise<void>; resolve: () => void } | null = null;
  /** Set while settleForExit runs. */
  private leaving: Leaving | null = null;
  private settling: Promise<ExitWrite> | null = null;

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
  private submit(ctx: ServiceCtx, base: string, headers: string[], row: Cell[], seq = this.seq++, at = Date.now(), held = false): void {
    if (!ctx.serviceKey) return;
    const folder = serviceDirName(ctx.serviceKey, ctx.serviceDate);
    const exit = this.exitRedirects.get(folder);
    if (exit) {
      if ("into" in exit) this.submit(exit.into, base, headers, row, seq, at, held);
      else this.writeBeside(exit.beside, [{ seq, ctx, base, headers, row, at, held }]);
      return;
    }
    const hold = this.holds.get(folder);
    if (hold && hold.op.phase !== "through") {
      if (!held && this.leaving) {
        this.leaving.held++;
        this.leaving.heldFolders.add(folder);
      }
      hold.parked.push({ seq, ctx, base, headers, row, at, held: true });
      return;
    }
    // A merge `through` with its files sends a merged-away service's rows into the folder it was merged into.
    const into = hold?.movedTo ?? ctx;
    this.track([{ ctx: into, base, headers, row, held }], this.appender(this.entry(into)!, base).append(headers, row));
  }

  /**
   * Count these rows in flight until their write says whether they landed. A
   * row that failed is its writer's to report (it logged it), except on the
   * way out, which keeps it with the rows still in flight: none of them is on
   * disk, and the way out says so.
   */
  private track(rows: InFlight[], write: Promise<boolean>): void {
    for (const r of rows) this.inFlight.add(r);
    this.unanswered += rows.length;
    void write.then((landed) => {
      this.unanswered -= rows.length;
      if (landed) this.landings += rows.length;
      for (const r of rows) {
        if (landed || !this.leaving) this.inFlight.delete(r);
        else r.refused = true;
        if (landed && r.held && this.leaving) this.leaving.heldWritten++;
      }
      if (this.unanswered === 0 && this.allAnswered) {
        this.allAnswered.resolve();
        this.allAnswered = null;
      }
    });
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
   * A reader told of the held rows whose push throws does not fail the work:
   * it is said on an [archive] line and added to `opts.notTold`, for the
   * caller to report.
   *
   * Holds do not exclude each other: two operations on one folder are
   * serialised by their caller (history-edit's queue). A withHold inside `fn`
   * joins this one, so mergeInto can hold what a merge already holds.
   */
  async withHold<T>(folders: string[], fn: () => Promise<T>, opts: { stoppedMessage?: string; startBy?: number; notTold?: string[] } = {}): Promise<T> {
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
      notTold: opts.notTold ?? [],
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
    op.notTold.push(...this.writeHeld(drained));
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
    const notTold = this.writeHeld(drained);
    for (const op of new Set(done.map((h) => h.op))) op.notTold.push(...notTold);
    for (const hold of done) hold.release();
  }

  /**
   * Hand rows a hold kept back to the writers, in the order they were
   * recorded, and say whose they were: the service written into, and the one
   * recorded for. Returns the readers whose push threw, as `<folder>
   * (<source>)`, for the merge or import that held them to report.
   */
  private writeHeld(rows: ParkedRow[]): string[] {
    rows.sort((a, b) => a.seq - b.seq);
    for (const p of rows) this.submit(p.ctx, p.base, p.headers, p.row, p.seq, p.at, p.held);
    const notTold: string[] = [];
    const said = new Set<string>();
    for (const p of rows) {
      for (const ctx of p.recordedFor ? [p.ctx, p.recordedFor] : [p.ctx]) {
        const key = `${ctx.serviceKey}\n${p.base}`;
        if (said.has(key)) continue;
        said.add(key);
        for (const fn of this.heldRowsWritten) {
          // The rows are with their writers already: one reader's push that
          // throws stops neither the next reader, nor the merge or import
          // (whose work is done; it reports this), nor the way out (which
          // counts it).
          try {
            fn(ctx, p.base);
          } catch (err) {
            const folder = serviceDirName(ctx.serviceKey, ctx.serviceDate);
            console.error(`[archive] ${scrub(folder)}: telling a reader that rows a hold kept back were written failed: ${scrubCause(errorMessage(err))}`);
            notTold.push(`${folder} (${p.base})`);
            if (this.leaving) this.leaving.listenerFailures++;
          }
        }
      }
    }
    return notTold;
  }

  /** The first raw file with a write out so long that it is taken as stuck (CsvAppender.unanswered), and how many more there are. */
  writeStuck(): { ctx: ServiceCtx; file: string; more: number } | null {
    const stuck = [...this.services.values()].flatMap((e) => [...e.appenders.values()].flatMap((a) => (a.unanswered === null ? [] : [{ ctx: e.ctx, file: a.unanswered }])));
    return stuck[0] ? { ...stuck[0], more: stuck.length - 1 } : null;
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
    await this.holdsLetGo(folder);
    const waits: Promise<void>[] = [];
    for (const [f, exit] of this.exitRedirects) if ("beside" in exit && (folder === undefined || f === folder)) waits.push(exit.beside.chain);
    for (const e of this.services.values()) {
      if (folder !== undefined && path.basename(e.dir) !== folder) continue;
      for (const a of e.appenders.values()) waits.push(a.settled());
    }
    await Promise.all(waits);
  }

  /** Resolves once no merge or import holds the folder (or any folder) without letting rows through. */
  private async holdsLetGo(folder?: string): Promise<void> {
    for (;;) {
      // A merge `through` with its raw files writes every row at once: nothing of it to wait for.
      const holds = (folder === undefined ? [...this.holds.values()] : [this.holds.get(folder)]).filter(
        (h): h is Hold => h !== undefined && h.op.phase !== "through",
      );
      if (holds.length === 0) return;
      await Promise.all(holds.map((h) => Promise.race([h.released, h.op.through])));
    }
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
   * On the way out (a stop, a restart or a crash; shutdown.ts, exitForRestart):
   * write every row still queued or held, so a restart loses none, and say
   * truthfully what landed.
   *
   * First, if a merge or an import holds a folder, up to exitLimits.holdWaitMs
   * for it to let go. A hold still open then belongs to work that will never
   * finish, and its rows are taken from it:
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
   * Then the writes, for as long as rows keep landing (drainForExit). What it
   * reports is counted row by row from what each write answered, never from
   * which of a timer and a write came first.
   *
   * Says what it did on [archive] lines. Never rejects. A second call while
   * one runs (a signal during a restart's way out) gets the same answer.
   */
  settleForExit(): Promise<ExitWrite> {
    this.settling ??= this.settle().finally(() => (this.settling = null));
    return this.settling;
  }

  private async settle(): Promise<ExitWrite> {
    const started = Date.now();
    const leaving: Leaving = { held: 0, heldWritten: 0, heldFolders: new Set(), listenerFailures: 0 };
    for (const r of this.inFlight) {
      if (!r.held) continue;
      leaving.held++;
      leaving.heldFolders.add(serviceDirName(r.ctx.serviceKey, r.ctx.serviceDate));
    }
    for (const h of this.holds.values()) {
      leaving.held += h.parked.length;
      if (h.parked.length > 0) leaving.heldFolders.add(h.folder);
    }
    // Stays set until keepUnwritten, the last step before the exit: a row whose
    // write fails meanwhile is kept with the rest (track).
    this.leaving = leaving;
    if (this.holds.size > 0 && !(await settles(this.holdsLetGo(), exitLimits.holdWaitMs))) this.takeFromHolds(started);
    const bound = await this.drainForExit(started + exitLimits.writeBudgetMs);
    // A write that finished while the event loop was busy has its callback
    // still to run: let it, so a row on disk is never reported as not.
    await ioTurn();
    return this.sayExit(started, bound);
  }

  /** settleForExit's holds that would not let go: stop their work, and send their rows to be written. */
  private takeFromHolds(started: number): void {
    const left = [...this.holds.values()];
    const sides: Hold[] = [];
    const letGo: Hold[] = [];
    for (const h of left) {
      const removing = h.op.phase === "writing" ? h.op.removing : null;
      if (h.op.phase !== "writing") letGo.push(h);
      else if (removing) {
        // Its rows are the target's now: kept for a folder gone by the next start, they would only be set aside.
        if (h.folder === removing.folder) {
          h.movedTo = removing.into;
          this.exitRedirects.set(h.folder, { into: removing.into });
        }
        letGo.push(h);
      } else sides.push(h);
    }
    const waiting = left.reduce((n, h) => n + h.parked.length, 0);
    console.warn(
      `[archive] on the way out: ${scrub(left.length)} folder(s) still held by a merge or import that will not finish after ` +
        `${scrub(((Date.now() - started) / 1000).toFixed(1))} s; writing the ${scrub(waiting)} row(s) recorded meanwhile` +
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
    for (const h of sides) {
      const beside: Beside = { dir: serviceDirPathOf(h.folder), busy: h.op.replacing, files: new Map(), chain: Promise.resolve() };
      this.exitRedirects.set(h.folder, { beside });
      this.writeBeside(beside, h.parked);
      h.parked = [];
      h.count = 1;
    }
    this.release([...letGo, ...sides]);
  }

  /**
   * Wait while rows keep landing, until every row handed to a writer has had
   * its answer, those handed over while this waits included (null); no row has
   * landed for exitLimits.writeStallMs of the process running ("stall"); or
   * `deadline` passes ("budget"). Not for rows a hold taken after the way out
   * began keeps in memory: nothing says it will let go, and they are kept.
   * Quiet time is counted in ticks, so an event loop stalled past the limit,
   * with the writes done and their callbacks waiting, counts as one tick, not
   * as a stalled disk.
   */
  private async drainForExit(deadline: number): Promise<ExitWrite["bound"]> {
    let seen = this.landings;
    let quietMs = 0;
    for (;;) {
      if (this.unanswered === 0) return null;
      await settles(this.answered(), EXIT_TICK_MS);
      if (this.unanswered === 0) return null;
      if (this.landings !== seen) {
        seen = this.landings;
        quietMs = 0;
      } else quietMs += EXIT_TICK_MS;
      if (quietMs >= exitLimits.writeStallMs) return "stall";
      if (Date.now() >= deadline) return "budget";
    }
  }

  /** Resolves when every row handed to a writer has had its write's answer. */
  private answered(): Promise<void> {
    if (!this.allAnswered) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      this.allAnswered = { promise, resolve };
    }
    return this.allAnswered.promise;
  }

  /** What the way out wrote, from the rows' own answers, on [archive] lines. */
  private sayExit(started: number, bound: ExitWrite["bound"]): ExitWrite {
    const { held, heldWritten, heldFolders, listenerFailures } = this.leaving!;
    const byFolder = new Map<string, number>();
    for (const { folder } of this.unwrittenRows()) byFolder.set(folder, (byFolder.get(folder) ?? 0) + 1);
    const unwritten = [...byFolder].sort(([a], [b]) => a.localeCompare(b)).map(([folder, rows]) => ({ folder, rows }));
    const unwrittenRows = unwritten.reduce((n, u) => n + u.rows, 0);
    const report: ExitWrite = {
      held,
      heldWritten,
      heldFolders: heldFolders.size,
      unwritten,
      unwrittenRows,
      bound: unwrittenRows === 0 ? null : bound,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      listenerFailures,
    };
    const heldPart = `row(s) recorded while a merge or import held ${scrub(report.heldFolders)} folder(s)`;
    if (unwrittenRows === 0) {
      if (held > 0) console.log(`[archive] on the way out: wrote ${scrub(heldWritten)} ${heldPart}, in ${scrub(report.seconds)} s.`);
      return report;
    }
    const heldLeft = held - heldWritten;
    const others = unwrittenRows - heldLeft;
    const which =
      held === 0 ? `${scrub(others)} row(s) queued`
      : heldLeft === 0 ? `wrote ${scrub(heldWritten)} of ${scrub(held)} ${heldPart}; ${scrub(others)} other row(s) queued`
      : `wrote ${scrub(heldWritten)} of ${scrub(held)} ${heldPart}; the other ${scrub(heldLeft)}` + (others > 0 ? `, and ${scrub(others)} other row(s) queued,` : "");
    // Why, from what each row's write answered: refused, still unanswered when
    // the wait ended, or never handed to a writer (parked by a late hold).
    const parked = [...this.holds.values()].reduce((n, h) => n + h.parked.length, 0);
    const refused = [...this.inFlight].filter((r) => r.refused).length;
    const waiting = unwrittenRows - parked - refused;
    const why =
      waiting === unwrittenRows ?
        bound === "budget" ? ", the longest the way out waits for them"
        : bound === "stall" ? " with no progress"
        : ": recorded as the way out finished"
      : refused === unwrittenRows ? ": the disk refused them, as the lines above say"
      : parked === unwrittenRows ? ": a merge or import that began on the way out holds them"
      : ": " +
        [
          refused > 0 ? `${scrub(refused)} refused by the disk, as the lines above say` : "",
          waiting > 0 ? `${scrub(waiting)} still being written ${bound === "budget" ? "when the way out stopped waiting" : bound === "stall" ? "with no progress" : "as the way out finished"}` : "",
          parked > 0 ? `${scrub(parked)} held by a merge or import that began on the way out` : "",
        ]
          .filter(Boolean)
          .join(", ");
    console.error(
      `[archive] on the way out: ${which} were not confirmed written after ${scrub(report.seconds)} s${why}: ` +
        `${unwritten.map((u) => `${scrub(u.folder)} (${scrub(u.rows)})`).join(", ")}.`,
    );
    return report;
  }

  /**
   * The last step of the way out (shutdown.ts), right before the exit: append
   * every row not on disk to exitRowsFile, for recoverExitRows to write on the
   * next start. Synchronous, because the process is about to exit, and because
   * an asynchronous write would queue in libuv's pool behind the very writes
   * that did not finish. On a disk that hangs rather than refusing, it hangs as
   * those writes did, and the line before it says what it is doing; a process
   * with writes stuck in the kernel cannot exit before they return anyway.
   * Returns how many rows were not on disk, and whether they were kept.
   */
  keepUnwritten(): { rows: number; kept: boolean } {
    this.leaving = null;
    const rows = this.unwrittenRows();
    if (rows.length === 0) return { rows: 0, kept: false };
    const name = path.basename(exitRowsFile());
    console.error(`[archive] on the way out: keeping the ${scrub(rows.length)} row(s) not confirmed written in ${scrub(name)}, to be written on the next start.`);
    try {
      mkdirSync(path.dirname(exitRowsFile()), { recursive: true });
      const existed = new Map<string, boolean>();
      const lines = rows.map(({ ctx, base, headers, row, folder }) => {
        if (!existed.has(folder)) existed.set(folder, existsSync(serviceDirPathOf(folder)));
        const kept: KeptRow = { serviceKey: ctx.serviceKey, serviceDate: ctx.serviceDate, base, headers, row: fileCells(headers, row), folderExisted: existed.get(folder)! };
        return JSON.stringify(kept) + "\n";
      });
      appendFileSync(exitRowsFile(), lines.join(""));
      // Kept now, and no write will answer for a refused row again; one still
      // unanswered leaves when it does (track), leaving being over.
      for (const r of this.inFlight) if (r.refused) this.inFlight.delete(r);
      return { rows: rows.length, kept: true };
    } catch (err) {
      console.error(`[archive] on the way out: ${scrub(name)} could not be written either, so those rows are lost: ${scrubCause(errorMessage(err))}`);
      return { rows: rows.length, kept: false };
    }
  }

  /** Every row not on disk: handed to a writer and not confirmed, or still parked by a hold (one taken after the way out let the others go). */
  private unwrittenRows(): (InFlight & { folder: string })[] {
    const out: (InFlight & { folder: string })[] = [];
    for (const r of this.inFlight) out.push({ ...r, folder: serviceDirName(r.ctx.serviceKey, r.ctx.serviceDate) });
    for (const h of this.holds.values()) for (const p of h.parked) out.push({ ...p, folder: h.folder });
    return out;
  }

  /**
   * On start, before anything records: write the rows the last way out kept
   * (keepUnwritten) into their services' files, and only then remove the file.
   *
   * Safe to run again on the same file: a row already on disk is not written
   * again, counting copies (a write the last process did not see finish may
   * have landed after it, and a start cut short in the middle of this leaves the
   * file to run again). A row leaves the file only once its raw file is synced;
   * one that cannot be written stays in it for the next start, without those that
   * were, as a merge may move them first. Rows of a recording merged away since go
   * into the one it was merged into. Lines that do not read, and other rows for a
   * folder that is gone, stay with it, or go to a file set aside beside it, never
   * deleted, before it is removed. Says what it did on [archive] lines and returns it.
   */
  async recoverExitRows(): Promise<ExitRowsRecovery> {
    const out: ExitRowsRecovery = { recovered: 0, alreadyOnDisk: 0, failed: 0, folderGone: 0, unreadable: 0, keptAs: null, readError: null };
    const file = exitRowsFile();
    const name = path.basename(file);
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch (err) {
      if (isNotFound(err)) return out;
      out.readError = scrubCause(errorMessage(err));
      console.error(`[archive] ${scrub(name)} could not be read, so the rows the last shutdown left in it are not written yet: ${out.readError}`);
      return out;
    }
    // Grouped by service and source: each group is checked against its own files.
    const groups = new Map<string, KeptRow[]>();
    // The lines not written (unreadable, or for a folder that is gone), set aside as they were.
    const aside: string[] = [];
    const lineOf = new Map<KeptRow, number>();
    const done = new Set<number>();
    // Where each merged-away recording's rows go; "unknown" when that could not be read.
    const into = new Map<string, ServiceCtx | null | "unknown">();
    const lines = text.split("\n");
    const whole = lines.length - 1;
    // A last line with no newline is one the last process did not finish writing. Ended here, so no row kept later runs on from it.
    if (lines[whole] !== "") {
      out.unreadable++;
      aside.push(lines[whole]! + "\n");
      lines.push("");
    }
    for (const [i, line] of lines.slice(0, whole).entries()) {
      let kept = keptRow(line);
      if (!kept) {
        out.unreadable++;
        aside.push(line + "\n");
        continue;
      }
      const { serviceKey } = kept;
      if (!into.has(serviceKey)) {
        // A merge that ended before its mark said so is settled first.
        into.set(serviceKey, await partWayMerges().then(() => mergedInto(serviceKey)).catch((err: unknown) => {
          console.error(`[archive] ${scrub(serviceKey)}: whether it was merged away could not be read, so its rows left from the last shutdown are not written yet: ${scrubCause(errorMessage(err))}`);
          return "unknown" as const;
        }));
        const target = into.get(serviceKey);
        if (target && target !== "unknown") console.log(`[archive] ${scrub(serviceKey)} was merged into ${scrub(target.serviceKey)}, so its rows left from the last shutdown go there.`);
      }
      const target = into.get(serviceKey);
      if (target === "unknown") {
        out.failed++;
        continue;
      }
      // One group with the target's own: their copies are counted against the same files.
      if (target) kept = { ...kept, serviceKey: target.serviceKey, serviceDate: target.serviceDate, folderExisted: false };
      lineOf.set(kept, i);
      const key = `${serviceDirName(kept.serviceKey, kept.serviceDate)}\n${kept.base}`;
      const group = groups.get(key);
      if (group) group.push(kept);
      else groups.set(key, [kept]);
    }
    for (const group of groups.values()) {
      const { serviceKey, serviceDate, base } = group[0]!;
      const folder = serviceDirName(serviceKey, serviceDate);
      let onDisk: ArchiveRow[];
      try {
        // A folder there when its rows were kept and gone now was merged away
        // or deleted since: writing would make it again, bare. Its rows are set
        // aside below. One never made yet is made.
        if (group.some((k) => k.folderExisted) && !(await fileExists(serviceDirPath(serviceKey, serviceDate)))) {
          const gone = group.filter((k) => k.folderExisted);
          out.folderGone += gone.length;
          for (const k of gone) aside.push(lines[lineOf.get(k)!]! + "\n");
          console.error(
            `[archive] ${scrub(folder)}: ${scrub(gone.length)} row(s) left from the last shutdown were not written: the folder was there when they were kept and is gone now (merged away or deleted since).`,
          );
          group.splice(0, group.length, ...group.filter((k) => !k.folderExisted));
          if (group.length === 0) continue;
        }
        onDisk = (await readArchiveRows(serviceDirPath(serviceKey, serviceDate), base)) ?? [];
      } catch (err) {
        console.error(`[archive] ${scrub(folder)}: ${scrubCause(errorMessage(err))}; its rows left from the last shutdown are not written yet.`);
        out.failed += group.length;
        continue;
      }
      // Copies of each row on disk that a kept row has not yet matched.
      const unmatched = new Map<string, number>();
      for (const r of onDisk) {
        const k = canonicalJson(r);
        unmatched.set(k, (unmatched.get(k) ?? 0) + 1);
      }
      const appender = this.appender(this.entry({ serviceKey, serviceDate })!, base);
      const results = await Promise.all(group.map(async (kept) => {
        // Keyed as a record, as the row read back is: canonicalJson does not
        // depend on column order, which a column named like a number upsets.
        const k = canonicalJson(Object.fromEntries(kept.headers.map((h, i) => [h, kept.row[i] ?? ""])));
        const n = unmatched.get(k) ?? 0;
        if (n > 0) unmatched.set(k, n - 1);
        return n > 0 ? "alreadyOnDisk" : (await appender.append(kept.headers, kept.row)) ? "recovered" : "failed";
      }));
      const synced = await syncRows(serviceDirPath(serviceKey, serviceDate), base).then(() => true, (err: unknown) => {
        console.error(`[archive] ${scrub(folder)}: its ${base} files could not be synced to disk, so its rows stay in ${scrub(name)}: ${scrubCause(errorMessage(err))}`);
        return false;
      });
      for (const [i, kept] of group.entries()) {
        const result = synced ? results[i]! : "failed";
        out[result]++;
        if (result !== "failed") done.add(lineOf.get(kept)!);
      }
    }
    if (out.recovered + out.alreadyOnDisk > 0) {
      console.log(
        `[archive] recovered ${scrub(out.recovered)} row(s) left from the last shutdown` +
          (out.alreadyOnDisk > 0 ? `; ${scrub(out.alreadyOnDisk)} more were already on disk` : "") +
          ".",
      );
    }
    try {
      if (out.failed > 0) {
        console.error(`[archive] ${scrub(out.failed)} row(s) left from the last shutdown could not be written; ${scrub(name)} is kept and tried again on the next start.`);
        const rest = lines.filter((_, i) => !done.has(i)).join("\n");
        if (rest !== text) await atomicWrite(file, rest);
      } else if (out.unreadable > 0 || out.folderGone > 0) {
        // Only the lines not written, so nothing in it is on disk already;
        // written and synced before the file they came from is removed.
        const keptAs = name.replace(/\.jsonl$/, `.${out.unreadable > 0 ? "unreadable" : "no-folder"}-${Date.now()}.jsonl`);
        await atomicWrite(path.join(path.dirname(file), keptAs), aside.join(""));
        out.keptAs = keptAs;
        await fs.rm(file);
        const notWritten = [
          out.unreadable > 0 ? `${scrub(out.unreadable)} line(s) could not be read and were not written` : "",
          out.folderGone > 0 ? `${scrub(out.folderGone)} row(s) for a folder that is gone were not written` : "",
        ];
        console.error(`[archive] ${scrub(name)}: ${notWritten.filter(Boolean).join("; ")}; they are kept in ${scrub(keptAs)}.`);
      } else await fs.rm(file);
    } catch (err) {
      console.error(
        `[archive] ${scrub(name)} could not be rewritten, set aside or removed after its rows were written; the next start reads it again and writes none twice that is still in its own folder: ${scrubCause(errorMessage(err))}`,
      );
    }
    return out;
  }

  /** Queue rows onto a folder's file beside the one being replaced, in the order they were recorded. Never rejects. */
  private writeBeside(beside: Beside, rows: ParkedRow[]): void {
    if (rows.length === 0) return;
    const landed = beside.chain
      .then(() => appendBeside(beside, rows))
      .then(
        () => true,
        (err: unknown) => {
          console.error(`[archive] on the way out: rows for ${scrub(path.basename(beside.dir))} could not be written beside the file being replaced: ${scrubCause(errorMessage(err))}`);
          return false;
        },
      );
    beside.chain = landed.then(() => undefined);
    this.track(rows.map(({ ctx, base, headers, row, held }) => ({ ctx, base, headers, row, held })), landed);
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
   * Move one service's raw files into another's folder, each with one rename under
   * a new number (`spl.csv` becomes `spl.101.csv`), then remove the emptied folder.
   * The archive is the source of truth (a restart rebuilds from it), so merging
   * only the derived records would be undone. No row is rewritten: a file is in one
   * folder or the other, so run again after a stop it moves what is still in the
   * source's, and every row is there once.
   *
   * Every read, refusal and new name comes before the first write. From then until
   * the source's folder is gone it cannot be stopped (HoldPhase), and both folders
   * are held; rows recorded for the source meanwhile are written into the target.
   * Returns each move, as `spl.csv to spl.101.csv`. Throws to the operator.
   */
  async mergeInto(source: ServiceCtx, target: ServiceCtx, run = new MergeRun()): Promise<string[]> {
    const srcDir = serviceDirPath(source.serviceKey, source.serviceDate);
    const tgtDir = serviceDirPath(target.serviceKey, target.serviceDate);
    if (srcDir === tgtDir) return [];
    const srcFolder = path.basename(srcDir);
    const tgtFolder = path.basename(tgtDir);
    return this.withHold([srcFolder, tgtFolder], async () => {
      run.plan = await planMoves(srcDir, tgtDir, run, run.names ?? [source.serviceKey, target.serviceKey]);
      // The last point it can stop with nothing written, its mark included (see HoldPhase).
      this.beginWrite(srcDir);
      let was: MergeMark | undefined;
      try {
        if (!run.again) await setMark(source.serviceKey, (m) => ((was = m), markOf(source, target, "started")));
        run.marked = true;
        if (run.plan.length > 0) {
          await fs.mkdir(tgtDir, { recursive: true });
          // The target's folder is on disk before a file is in it, made now or by a run that stopped before this.
          await syncDirectory(archiveRoot());
        }
        for (const file of run.plan) {
          this.beginWrite(file.to);
          await fs.rename(file.from, file.to).catch((err: unknown) => {
            throw new Error(`${path.basename(file.from)} in archive folder ${srcFolder} could not be moved (${errnoCode(err) ?? "error"}).`, { cause: err });
          });
          file.moved = true;
        }
        // The new names first: a power cut between the two leaves both, never neither.
        for (const dir of [tgtDir, srcDir]) if (await taken(dir)) await syncDirectory(dir);

        this.beginRemove(srcFolder, target);
        await removeEmptied(srcDir, tgtFolder);
        // Gone: what waits for it now belongs to the target, and must not recreate it.
        const src = this.holds.get(srcFolder);
        if (src) src.movedTo = target;
        await this.rewriteManifest(target, tgtDir);
      } catch (err) {
        // A rename can land and still fail, so the folder is asked; one that cannot be told counts as moved.
        for (const file of run.plan) file.moved ||= !(await taken(file.from).catch(() => false));
        // Every file is still in the source's folder: nothing to finish, so nothing stays locked.
        if (!run.again && run.plan.every((file) => !file.moved)) {
          run.marked = false;
          await setMark(source.serviceKey, () => was).catch((e: unknown) =>
            console.warn(`[archive] merge ${scrub(srcFolder)} -> ${scrub(tgtFolder)}: moved nothing, but its mark could not be taken off, so press Merge again: ${scrubCause(errorMessage(e))}`),
          );
        }
        throw err;
      }
      return run.plan.map((f) => `${path.basename(f.from)} to ${path.basename(f.to)}`);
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

/** Every raw file of `base` in `dir` on disk to stay, and the names that lead to it. */
async function syncRows(dir: string, base: string): Promise<void> {
  for (const file of await rolledFiles(dir, base)) {
    const fh = await fs.open(path.join(dir, file), process.platform === "win32" ? "r+" : "r"); // Windows syncs only what it may write
    await fh.sync().finally(() => fh.close());
  }
  for (const d of [dir, archiveRoot(), path.dirname(archiveRoot())]) await syncDirectory(d);
}

/** One line of exitRowsFile, or null when it is not one. */
function keptRow(line: string): KeptRow | null {
  let v: unknown;
  try {
    v = parseJson(line, "a kept row");
  } catch {
    return null; // a torn or damaged line: counted by the caller, which keeps the file
  }
  if (!isRecord(v)) return null;
  const { serviceKey, serviceDate, base, headers, row } = v;
  if (typeof serviceKey !== "string" || serviceKey === "" || typeof serviceDate !== "string") return null;
  if (!(ARCHIVE_SOURCES as readonly unknown[]).includes(base)) return null;
  if (!Array.isArray(headers) || !Array.isArray(row) || headers.length !== row.length) return null;
  if (!headers.every((h) => typeof h === "string") || !row.every((c) => typeof c === "string")) return null;
  // Missing: taken as a folder not made yet, so its rows are written.
  const { folderExisted = false } = v;
  if (typeof folderExisted !== "boolean") return null;
  return { serviceKey, serviceDate, base: base as string, headers: headers as string[], row: row as string[], folderExisted };
}

/** A row's cells as its file holds them once written and read back: a number as its text, NaN as `NaN`, null as empty. */
function fileCells(headers: string[], row: Cell[]): string[] {
  return cellsUnder(headers, parseRows(encodeRow(row))[0] ?? []);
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

/**
 * Every raw file in `srcDir` and its new name in `tgtDir`: past the highest number
 * there, and FIRST_MERGED at least. Reads every file of both first, so one that
 * cannot be read refuses the merge, and refuses a file whose rows the target holds
 * already. A run after a stop skips that: every file was checked by the first, and
 * a refusal now would leave both services locked.
 */
async function planMoves(srcDir: string, tgtDir: string, run: MergeRun, [from, into]: readonly [string, string]): Promise<FileMove[]> {
  const plan: FileMove[] = [];
  const already = new Map<string, string[]>();
  for (const base of ARCHIVE_SOURCES) {
    const files = await rolledFiles(srcDir, base);
    if (files.length === 0) continue;
    const names = run.again ? [] : await filesAlreadyIn(srcDir, tgtDir, base);
    if (names.length > 0) already.set(base, names);
    let n = Math.max(FIRST_MERGED - 1, ...(await rolledFiles(tgtDir, base)).map((name) => rollIndex(name, base)));
    for (const name of files) {
      let to: string;
      do {
        if (++n > MAX_ROLL) throw new Refused(`"${into}" has no file number left for ${name} of "${from}": a recording holds ${MAX_ROLL} files of a kind at most. Nothing was changed.`, 409);
        to = path.join(tgtDir, `${base}.${n}.csv`);
        // A rename replaces what is there, and SPL.101.CSV is spl.101.csv on some disks.
      } while (await taken(to));
      plan.push({ base, from: path.join(srcDir, name), to, moved: false });
    }
  }
  if (already.size > 0) {
    console.warn(
      `[archive] merge ${scrub(path.basename(srcDir))} -> ${scrub(path.basename(tgtDir))} was refused: every row of ` +
        `${scrub([...already.values()].flat().join(", "))} in ${scrub(path.basename(srcDir))} is in the target already. Nothing was changed.`,
    );
    throw new Refused(alreadyInSentence(from, into, [...already.keys()]), 409);
  }
  return plan;
}

/** Remove a merged-away service's folder: its manifest and dead scratch files, then the folder. Anything else in it stays, and is named. */
async function removeEmptied(dir: string, into: string): Promise<void> {
  if (!(await taken(dir))) return;
  const stays: string[] = [];
  for (const name of await fs.readdir(dir)) {
    if (name === "manifest.json" || isWriteTempName(name)) await fs.rm(path.join(dir, name), { force: true });
    else stays.push(name);
  }
  if (stays.length === 0) await fs.rmdir(dir);
  else console.warn(`[archive] merge ${scrub(path.basename(dir))} -> ${scrub(into)}: left its folder in place, as it holds ${scrub(stays.join(", "))}`);
}

/** Whether anything is at this path, by any spelling the disk takes for it. Throws when that cannot be told. */
const taken = (file: string): Promise<boolean> =>
  fs.lstat(file).then(() => true, (err: unknown) => (isNotFound(err) ? false : Promise.reject(err)));

export const sampleArchive = new SampleArchive();

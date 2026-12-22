// sample-archive.ts — the raw layer's front door.
//
// The record methods are called on the live tick: they never block or throw,
// no serviceKey means a no-op, writes queue on the appender's chain, and a
// failure is logged there. Closing a service waits for those writes; see
// closeService. A merge or an import that rewrites a service's folder holds it
// (withHold): rows recorded meanwhile wait in memory and are written when it
// lets go. See docs/data-archive.md.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { BaptismRawFields } from "../../types/stage.js";
import { isNotFound } from "../errors.js";
import { scrub } from "../scrub.js";
import { armTimeout, cleared } from "../timers.js";
import { atomicWrite } from "../write-queue.js";
import { serviceDirName, serviceDirPath } from "./archive-paths.js";
import { readArchiveRows, rolledFiles, rowsByTime, unreadableArchiveFile, type ArchiveRow } from "./archive-rows.js";
import { CsvAppender } from "./csv-appender.js";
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
}

/** One folder a merge or an import is working on. */
interface Hold {
  /** How many withHold calls hold it: a merge holds the folders it hands mergeInto, which holds them again. */
  count: number;
  parked: ParkedRow[];
  /** Rows refused at the cap (holdLimits.maxParkedRows). */
  dropped: number;
  /** Where the parked rows go instead: the target of a merge that removed this folder. */
  movedTo: ServiceCtx | null;
  released: Promise<void>;
  release: () => void;
  timer: NodeJS.Timeout | null;
}

/**
 * Bounds on a hold. Exported so a test runs the real path with small numbers.
 *
 * The cap: a merge or an import holds a folder for seconds. One that has parked
 * this many rows (hours of a meter at once a second) is stuck on a disk that
 * does not answer. Past it, further rows for the folder are dropped, counted,
 * and said on an [archive] line, rather than written through: written through,
 * they race the very rewrite the hold is there for, and on a hung disk they
 * only pile up in the appender's chain instead. The rows kept are the earliest,
 * a run with one gap at its end rather than holes through it.
 */
export const holdLimits = { maxParkedRows: 20_000, warnAfterMs: 30_000 };

class SampleArchive {
  private services = new Map<string, ServiceEntry>();
  /** Keyed by folder name (serviceDirName), not serviceKey: a folder is what a merge or an import rewrites. */
  private holds = new Map<string, Hold>();
  private seq = 0;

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
   * alternation, and readArchiveRows concatenates rolled files in file order, so a
   * rebuild would walk rows out of time order. An automation row writes empty
   * cells where a `kind=item` row carries identity (see rebuildTimelineRecord).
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
    const hold = this.holds.get(folder);
    if (!hold) {
      void this.appender(this.entry(ctx)!, base).append(headers, row);
      return;
    }
    if (hold.parked.length >= holdLimits.maxParkedRows) {
      if (hold.dropped++ === 0) {
        console.error(
          `[archive] ${scrub(folder)}: ${scrub(hold.parked.length)} rows are waiting for a merge or import that has not finished; ` +
            "dropping rows recorded for this service until it does.",
        );
      }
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
   * Holds do not exclude each other: two operations on one folder are
   * serialised by their caller (history-edit's queue). Holding a folder twice
   * is counted, so mergeInto can hold what a merge already holds.
   */
  async withHold<T>(folders: string[], fn: () => Promise<T>): Promise<T> {
    const held = [...new Set(folders)].sort();
    for (const folder of held) this.hold(folder);
    try {
      const open = [...this.services.values()].filter((e) => held.includes(path.basename(e.dir)));
      await Promise.all(open.map((e) => this.closeService(e.ctx.serviceKey)));
      return await fn();
    } finally {
      this.release(held);
    }
  }

  private hold(folder: string): void {
    const existing = this.holds.get(folder);
    if (existing) {
      existing.count++;
      return;
    }
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const hold: Hold = { count: 1, parked: [], dropped: 0, movedTo: null, released, release, timer: null };
    hold.timer = armTimeout(() => {
      console.warn(
        `[archive] ${scrub(folder)} has been held by a merge or import for ${scrub(Math.round(holdLimits.warnAfterMs / 1000))} s; ` +
          `${scrub(hold.parked.length)} row(s) recorded since are waiting in memory.`,
      );
    }, holdLimits.warnAfterMs);
    hold.timer.unref();
    this.holds.set(folder, hold);
  }

  /** Let go of these folders, and write what waited for each one no longer held. No await: a row recorded after must not get ahead. */
  private release(folders: string[]): void {
    const drained: ParkedRow[] = [];
    const done: Hold[] = [];
    for (const folder of folders) {
      const hold = this.holds.get(folder);
      if (!hold || --hold.count > 0) continue;
      this.holds.delete(folder);
      hold.timer = cleared(hold.timer);
      const into = hold.movedTo;
      for (const p of hold.parked) drained.push(into ? { ...p, ctx: into } : p);
      if (hold.parked.length > 0 || hold.dropped > 0) {
        const waited = (Date.now() - hold.parked[0]!.at) / 1000;
        console.log(
          `[archive] ${scrub(folder)}: writing ${scrub(hold.parked.length)} row(s) recorded while a merge or import held it` +
            (into ? ` into ${scrub(serviceDirName(into.serviceKey, into.serviceDate))}, where they were merged` : "") +
            `, the oldest after ${scrub(waited.toFixed(1))} s` +
            (hold.dropped > 0 ? `; ${scrub(hold.dropped)} more were dropped at the limit.` : "."),
        );
      }
      done.push(hold);
    }
    drained.sort((a, b) => a.seq - b.seq);
    for (const p of drained) this.submit(p.ctx, p.base, p.headers, p.row, p.seq, p.at);
    for (const hold of done) hold.release();
  }

  /**
   * Settle every queued write, of one folder or of all of them, including rows
   * waiting on a hold. Readers await this first: appends are queued, not
   * awaited (GET /api/baptism/lane without it comes back a row short;
   * baptism-lane-route.test.ts fails on it). Do not remove a reader's call.
   * Never call it inside withHold on a folder it covers: it waits for the hold.
   */
  async flush(folder?: string): Promise<void> {
    for (;;) {
      const holds = folder === undefined ? [...this.holds.values()] : [this.holds.get(folder)].filter((h) => h !== undefined);
      if (holds.length === 0) break;
      await Promise.all(holds.map((h) => h.released));
    }
    const waits: Promise<void>[] = [];
    for (const e of this.services.values()) {
      if (folder !== undefined && path.basename(e.dir) !== folder) continue;
      for (const a of e.appenders.values()) waits.push(a.settled());
    }
    await Promise.all(waits);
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
        await readArchiveRows(tgtDir, base); // every target file reads, or nothing is written
        plan.push({ base, srcRows, tgtRows: await baseFileRows(tgtDir, base) });
      }

      const moved: Record<string, number> = {};
      for (const { base, srcRows, tgtRows } of plan) {
        const all = rowsByTime([...tgtRows, ...srcRows]);
        const header = unionHeader(all);
        await fs.mkdir(tgtDir, { recursive: true });
        const body = [encodeRow(header), ...all.map((r) => encodeRow(header.map((h) => r[h] ?? "")))].join("");
        await atomicWrite(path.join(tgtDir, `${base}.csv`), body);
        moved[base] = srcRows.length;
      }

      await fs.rm(srcDir, { recursive: true, force: true });
      // Gone: what waits for it now belongs to the target, and must not recreate it.
      this.holds.get(srcFolder)!.movedTo = target;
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

/** The rows of `base.csv` alone, the one file a merge rewrites; none when it
 *  is not there. The caller has already read every file of the source. */
async function baseFileRows(dir: string, base: string): Promise<ArchiveRow[]> {
  let text: string;
  try {
    text = await fs.readFile(path.join(dir, `${base}.csv`), "utf8");
  } catch (err) {
    if (isNotFound(err)) return [];
    throw unreadableArchiveFile(dir, `${base}.csv`, err);
  }
  const [header, ...rows] = parseRows(text);
  if (!header) return [];
  // As readArchiveRows keys them: no prototype, every column kept.
  return rows.map((r) => {
    const rec: ArchiveRow = Object.create(null);
    const cells = cellsUnder(header, r);
    header.forEach((h, i) => (rec[h] = cells[i]));
    return rec;
  });
}

/** Every column across the rows, `at` first, then first-seen order. */
function unionHeader(rows: ArchiveRow[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) seen.add(k);
  seen.delete("at");
  return ["at", ...seen];
}

export const sampleArchive = new SampleArchive();

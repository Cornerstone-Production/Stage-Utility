// sample-archive.ts — the raw layer's front door.
//
// The record methods are called on the live tick: they never block or throw,
// no serviceKey means a no-op, writes queue on the appender's chain, and a
// failure is logged there. Closing a service waits for those writes; see
// closeService. See docs/data-archive.md.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { BaptismRawFields } from "../../types/stage.js";
import { atomicWrite } from "../write-queue.js";
import { serviceDirPath } from "./archive-paths.js";
import { readArchiveRows, rolledFiles, rowsByTime, type ArchiveRow } from "./archive-rows.js";
import { CsvAppender } from "./csv-appender.js";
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

class SampleArchive {
  private services = new Map<string, ServiceEntry>();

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
    const e = this.entry(ctx);
    if (!e) return;
    const keys = Object.keys(metrics).sort();
    void this.appender(e, "spl").append(
      ["at", "itemId", "item", ...keys],
      [new Date().toISOString(), itemId, itemTitle, ...keys.map((k) => metrics[k])],
    );
  }

  recordAttendance(ctx: ServiceCtx, fields: Record<string, number | null>): void {
    const e = this.entry(ctx);
    if (!e) return;
    const keys = Object.keys(fields).sort();
    void this.appender(e, "attendance").append(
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
    const e = this.entry(ctx);
    if (!e) return;
    void this.appender(e, "events").append(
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
    const e = this.entry(ctx);
    if (!e) return;
    void this.appender(e, "baptism").append(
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
   * Settle every queued write. Readers await this first: appends are queued, not
   * awaited (GET /api/baptism/lane without it comes back a row short;
   * baptism-lane-route.test.ts fails on it). Do not remove a reader's call.
   */
  async flush(): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const e of this.services.values()) for (const a of e.appenders.values()) waits.push(a.settled());
    await Promise.all(waits);
  }

  /** Record what this service produced, so an importer knows what to expect.
   *  From the directory, not this process's appenders: those miss what an
   *  earlier run wrote before a restart, and a file one of them passed over. */
  async writeManifest(ctx: ServiceCtx): Promise<void> {
    const e = this.entry(ctx);
    if (!e) return;
    await this.flush(); // name the files that actually landed, not the ones queued
    await this.rewriteManifest(ctx, e.dir);
  }

  /**
   * Move one service's raw rows into another's, then remove the source. The
   * archive is the source of truth (a restart rebuilds from it), so merging only
   * the derived records would be undone.
   *
   * Rewrites the target sorted by time over the union header (an appended earlier
   * fragment would misdate every item). Every file is read before the first write.
   * Returns rows moved per source: those the target did not already hold. Throws
   * to the operator.
   *
   * Safe to run again after it failed part-way. Each step after the first write
   * (dropping a rolled file, the next source's write, removing the source) can
   * fail and leave rows in two places: the source still there beside a target
   * that holds its rows, or a rolled file beside the union that holds its rows.
   * Read again, they were written twice, and a retry doubled every baptism row.
   * So a row is written once however many places it is read from (rowIdentity).
   */
  async mergeInto(source: ServiceCtx, target: ServiceCtx): Promise<Record<string, number>> {
    const srcDir = serviceDirPath(source.serviceKey, source.serviceDate);
    const tgtDir = serviceDirPath(target.serviceKey, target.serviceDate);
    if (srcDir === tgtDir) return {};

    // Rows still queued land before the read, so they are merged, not lost.
    await Promise.all([this.closeService(source.serviceKey), this.closeService(target.serviceKey)]);
    const plan: { base: string; srcRows: ArchiveRow[]; tgtRows: ArchiveRow[]; tgtRolled: string[] }[] = [];
    for (const base of ARCHIVE_SOURCES) {
      const srcRows = await readArchiveRows(srcDir, base);
      if (!srcRows || srcRows.length === 0) continue;
      const tgtRows = (await readArchiveRows(tgtDir, base)) ?? [];
      plan.push({ base, srcRows, tgtRows, tgtRolled: await rolledFiles(tgtDir, base) });
    }

    const moved: Record<string, number> = {};
    for (const { base, srcRows, tgtRows, tgtRolled } of plan) {
      const seen = new Set<string>();
      const all = rowsByTime([...tgtRows, ...srcRows]).filter((r) => {
        const id = rowIdentity(r);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      const header = unionHeader(all);
      await fs.mkdir(tgtDir, { recursive: true });
      const body = [encodeRow(header), ...all.map((r) => encodeRow(header.map((h) => r[h] ?? "")))].join("");
      await atomicWrite(path.join(tgtDir, `${base}.csv`), body);
      // The union is in `${base}.csv`; rolled files would read back as duplicates.
      for (const name of tgtRolled) {
        if (name !== `${base}.csv`) await fs.rm(path.join(tgtDir, name), { force: true });
      }
      const held = new Set(tgtRows.map(rowIdentity));
      moved[base] = srcRows.filter((r) => !held.has(rowIdentity(r))).length;
    }

    // Again, for a writer opened during the merge: the target's would hold
    // the pre-merge header.
    await Promise.all([this.closeService(source.serviceKey), this.closeService(target.serviceKey)]);
    await fs.rm(srcDir, { recursive: true, force: true });
    await this.rewriteManifest(target, tgtDir);
    return moved;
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

/**
 * What a row says, whichever file's header it was read under: a column it lacks
 * and an empty cell are the same, since the union rewrite fills one with the
 * other. Two rows alike in every cell, stamp to the millisecond included, are
 * one row read twice.
 */
function rowIdentity(r: ArchiveRow): string {
  return JSON.stringify(
    Object.keys(r)
      .filter((k) => r[k] !== "")
      .sort()
      .map((k) => [k, r[k]]),
  );
}

/** Every column across the rows, `at` first, then first-seen order. */
function unionHeader(rows: ArchiveRow[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) seen.add(k);
  seen.delete("at");
  return ["at", ...seen];
}

export const sampleArchive = new SampleArchive();

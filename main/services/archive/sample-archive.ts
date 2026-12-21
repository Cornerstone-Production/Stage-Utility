// sample-archive.ts — the raw layer's front door.
//
// The record methods are called on the live tick: they never block or throw,
// no serviceKey means a no-op, writes queue on the appender's chain, and a
// failure is logged there. Closing a service waits for those writes; see
// closeService. See docs/data-archive.md.

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { BaptismRawFields } from "../../types/stage.js";
import { atomicWrite } from "../write-queue.js";
import { archiveRoot, isInside, serviceDirPath } from "./archive-paths.js";
import { readArchiveRows, rolledFiles, rowsByTime, unreadableArchiveFile, type ArchiveRow } from "./archive-rows.js";
import { CsvAppender } from "./csv-appender.js";
import { encodeRow } from "../csv.js";
import { isNotFound } from "../errors.js";
import { scrub } from "../scrub.js";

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
   * Returns rows moved per source. Throws to the operator.
   *
   * Safe to run again after it failed part-way. Each step after the first write
   * (dropping a rolled file, the next source's write, removing the source) can
   * fail and leave rows in two places: the source beside a target that holds
   * its rows, or a rolled file beside the union that holds its rows. Read again,
   * they were written twice, and a retry doubled every baptism row. Content
   * cannot tell those copies apart from two real rows alike to the millisecond
   * (two presses joining one cue log the same `skipped` row in one tick), so the
   * merge says what it is about to write, in the source's MERGE_JOURNAL, before
   * the first write. A retry finds a source whose union is already in the target
   * by that, finishes it, and merges the rest as new. The journal goes with the
   * source, last.
   */
  async mergeInto(source: ServiceCtx, target: ServiceCtx): Promise<Record<string, number>> {
    const srcDir = serviceDirPath(source.serviceKey, source.serviceDate);
    const tgtDir = serviceDirPath(target.serviceKey, target.serviceDate);
    if (srcDir === tgtDir) return {};

    // Rows still queued land before the read, so they are merged, not lost.
    await Promise.all([this.closeService(source.serviceKey), this.closeService(target.serviceKey)]);
    let earlier = await readMergeJournal(srcDir);
    if (earlier && earlier.target !== path.basename(tgtDir)) {
      // Refused only while some of the source is in that other recording: one
      // deleted or merged away since leaves nothing to finish, and refusing
      // would strand the source for good.
      if (await anyLanded(earlier)) {
        throw new Error(
          "An earlier merge of this recording into a different one stopped part-way. " +
            "Merge it into that recording again to finish it; its raw samples are already partly there.",
        );
      }
      console.log(
        `[archive] merge ${scrub(source.serviceKey)}: an earlier merge into ${scrub(earlier.target)} stopped part-way ` +
          "and left nothing there; merging afresh",
      );
      earlier = null;
    }

    const landed = new Map<string, JournalEntry>();
    const plan: { base: string; body: string; entry: JournalEntry; moved: number }[] = [];
    for (const base of ARCHIVE_SOURCES) {
      const tgtRolled = await rolledFiles(tgtDir, base);
      const prior = earlier && Object.hasOwn(earlier.bases, base) ? earlier.bases[base] : undefined;
      if (prior && (await hasLanded(tgtDir, base, prior))) {
        // Only files the earlier run read and that are still here: the names
        // come off disk, so one naming anything else is not followed.
        landed.set(base, { ...prior, superseded: prior.superseded.filter((n) => n !== `${base}.csv` && tgtRolled.includes(n)) });
        continue;
      }
      const srcRows = await readArchiveRows(srcDir, base);
      if (!srcRows || srcRows.length === 0) continue;
      const tgtRows = (await readArchiveRows(tgtDir, base)) ?? [];
      const all = rowsByTime([...tgtRows, ...srcRows]);
      const header = unionHeader(all);
      const body = [encodeRow(header), ...all.map((r) => encodeRow(header.map((h) => r[h] ?? "")))].join("");
      const superseded = tgtRolled.filter((n) => n !== `${base}.csv`);
      plan.push({ base, body, entry: { ...fingerprint(body), superseded }, moved: srcRows.length });
    }
    if (landed.size > 0) {
      console.log(
        `[archive] merge ${scrub(source.serviceKey)} -> ${scrub(target.serviceKey)}: finishing a merge that stopped part-way; ` +
          `${scrub([...landed.keys()].join(", "))} already in the target`,
      );
    }

    if (plan.length > 0) {
      const journal: MergeJournal = { target: path.basename(tgtDir), bases: Object.fromEntries([...landed, ...plan.map((p) => [p.base, p.entry] as const)]) };
      await atomicWrite(path.join(srcDir, MERGE_JOURNAL), JSON.stringify(journal));
    }
    const moved: Record<string, number> = {};
    for (const [base, entry] of landed) {
      await dropFiles(tgtDir, entry.superseded);
      moved[base] = 0;
    }
    for (const { base, body, entry, moved: n } of plan) {
      await fs.mkdir(tgtDir, { recursive: true });
      await atomicWrite(path.join(tgtDir, `${base}.csv`), body);
      // The union is in `${base}.csv`; rolled files would read back as duplicates.
      await dropFiles(tgtDir, entry.superseded);
      moved[base] = n;
    }

    // Again, for a writer opened during the merge: the target's would hold
    // the pre-merge header.
    await Promise.all([this.closeService(source.serviceKey), this.closeService(target.serviceKey)]);
    await removeSource(srcDir);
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
 * In a source's folder while a merge of it is under way: the target, and per
 * source file the union about to be written there and the target's rolled
 * files it replaces. Not a CSV, so no row reader or manifest names it. Never
 * exported or imported (archive-bundle.ts): it holds for this box's files only,
 * and on a box whose source folder holds other rows, an entry it calls landed
 * would skip reading them and then delete them with the source.
 */
export const MERGE_JOURNAL = "merge.json";

interface JournalEntry {
  bytes: number;
  sha256: string;
  superseded: string[];
}

interface MergeJournal {
  target: string;
  bases: Record<string, JournalEntry>;
}

function fingerprint(body: string | Buffer): { bytes: number; sha256: string } {
  const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  return { bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex") };
}

/** The journal an earlier merge of this source left, or null. One that cannot
 *  be read or makes no sense throws: guessing would write rows twice or not at all. */
async function readMergeJournal(srcDir: string): Promise<MergeJournal | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(srcDir, MERGE_JOURNAL), "utf8");
  } catch (err) {
    if (isNotFound(err)) return null;
    throw unreadableArchiveFile(srcDir, MERGE_JOURNAL, err);
  }
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    j = null;
  }
  const entryOk = (e: unknown): e is JournalEntry =>
    typeof e === "object" && e !== null &&
    Number.isInteger((e as JournalEntry).bytes) && typeof (e as JournalEntry).sha256 === "string" &&
    Array.isArray((e as JournalEntry).superseded) && (e as JournalEntry).superseded.every((n) => typeof n === "string");
  const ok =
    typeof j === "object" && j !== null &&
    typeof (j as MergeJournal).target === "string" &&
    typeof (j as MergeJournal).bases === "object" && (j as MergeJournal).bases !== null &&
    Object.values((j as MergeJournal).bases).every(entryOk);
  if (!ok) throw unreadableArchiveFile(srcDir, MERGE_JOURNAL, new Error("not a merge journal"));
  return j as MergeJournal;
}

/** Whether the union this entry describes is in the target: its file begins
 *  with exactly those bytes. Before the write it cannot, since the union holds
 *  source rows the target does not. */
async function hasLanded(tgtDir: string, base: string, entry: JournalEntry): Promise<boolean> {
  let buf: Buffer;
  try {
    buf = await fs.readFile(path.join(tgtDir, `${base}.csv`));
  } catch (err) {
    if (isNotFound(err)) return false;
    throw unreadableArchiveFile(tgtDir, `${base}.csv`, err);
  }
  if (buf.length < entry.bytes) return false;
  return fingerprint(buf.subarray(0, entry.bytes)).sha256 === entry.sha256;
}

/** Whether any union a journal describes is in the target it names. A name
 *  that would leave the archive root names nothing: it came off disk. */
async function anyLanded(journal: MergeJournal): Promise<boolean> {
  const dir = path.join(archiveRoot(), journal.target);
  if (!isInside(archiveRoot(), dir) || path.resolve(path.dirname(dir)) !== path.resolve(archiveRoot())) return false;
  for (const [base, entry] of Object.entries(journal.bases)) if (await hasLanded(dir, base, entry)) return true;
  return false;
}

async function dropFiles(dir: string, names: string[]): Promise<void> {
  for (const name of names) await fs.rm(path.join(dir, name), { force: true });
}

/** Everything but the journal first, so a removal that fails part-way leaves
 *  the journal beside whatever source rows are left, and a retry knows them. */
async function removeSource(srcDir: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(srcDir);
  } catch (err) {
    if (isNotFound(err)) return;
    throw err;
  }
  for (const name of names) {
    if (name !== MERGE_JOURNAL) await fs.rm(path.join(srcDir, name), { recursive: true, force: true });
  }
  await fs.rm(srcDir, { recursive: true, force: true });
}

/** Every column across the rows, `at` first, then first-seen order. */
function unionHeader(rows: ArchiveRow[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) seen.add(k);
  seen.delete("at");
  return ["at", ...seen];
}

export const sampleArchive = new SampleArchive();

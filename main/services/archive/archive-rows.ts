// archive-rows.ts — reading a service's raw CSVs back as rows.
//
// One source's rows may be spread across rolled files (`spl.csv`, `spl.2.csv`, …)
// when a meter changed its column set mid-service — see csv-appender.ts. Every
// reader of the raw layer walks the roll: rebuild and the history merge.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { StoreReadError } from "../data-store.js";
import { isNotFound } from "../errors.js";
import { cellsUnder, completeRowsEnd, parseRows } from "../csv.js";
import { ioTurn } from "../timers.js";

/** Every source a merge must move. archive-sources.test.ts holds the list: a
 *  source missing here is one a history merge leaves behind. */
export const ARCHIVE_SOURCES = ["spl", "attendance", "events", "baptism"] as const;

/** A parsed row keyed by its file's header. Key order is the header's order. */
export type ArchiveRow = Record<string, string>;

/**
 * Every row of one source within one service directory, across rolled files.
 *
 * Returns null when the source was never recorded, which is different from a
 * source that recorded a header and no rows — callers distinguish "nothing to
 * rebuild from" (leave the stored record alone) from "recorded, but empty".
 *
 * Throws a StoreReadError for a file that is there and cannot be read, rather
 * than answering from the rest: a rebuild would replace a record with less.
 */
export async function readArchiveRows(dir: string, base: string): Promise<ArchiveRow[] | null> {
  const out: ArchiveRow[] = [];
  let found = false;
  // Every rolled file that is there, not a walk that stops at the first
  // missing number: a gap (`spl.csv` absent while `spl.2.csv` exists, or a
  // file the appender passed over) must not hide the rows after it.
  for (const name of await rolledFiles(dir, base)) {
    let text: string;
    try {
      text = await fs.readFile(path.join(dir, name), "utf8");
    } catch (err) {
      if (isNotFound(err)) continue; // removed since the listing
      throw unreadableArchiveFile(dir, name, err);
    }
    found = true;
    // A loop, not push(...rows): a spread passes one argument per row, and a
    // file of about 120,000 rows overflows the stack.
    for (const row of archiveFileRows(text)) out.push(row);
  }
  return found ? out : null;
}

/**
 * The files of one source in `dir` whose every row `other` holds already, counting
 * copies: what a merge stopped by a build that rewrote files left. Never one with a
 * header and no rows. Reads every file of both.
 */
export async function filesAlreadyIn(dir: string, other: string, base: string): Promise<string[]> {
  const theirs = new RawRows(await rawTexts(other, base));
  const out: string[] = [];
  for (const name of await rolledFiles(dir, base)) if (await theirs.holds([await rawText(dir, name)])) out.push(name);
  return out;
}

/** The rows of one service's raw files of one kind, to ask whether another's are among them. */
export class RawRows {
  private counts: Map<string, number> | undefined;
  /** `exact`, for what is deleted on the strength of it: a row is every cell, extra ones too, under one header, and a torn last line is one. */
  constructor(private readonly texts: string[], private readonly exact = false) {}

  /** How many rows these texts hold, and how many of them are not here, counting copies. */
  async compare(texts: string[]): Promise<{ rows: number; missing: number }> {
    this.counts ??= await rowCounts(this.texts, this.exact);
    let [rows, missing] = [0, 0];
    for (const [row, n] of await rowCounts(texts, this.exact)) {
      rows += n;
      missing += Math.max(0, n - (this.counts.get(row) ?? 0));
    }
    return { rows, missing };
  }

  /** How many rows these texts hold when every one is here, counting copies; null when one is not. Parses all of it only when each text's first stamp is here. */
  async holds(texts: string[]): Promise<number | null> {
    const first = texts.map((text) => archiveFileRows(text.slice(0, 4096))[0] ?? archiveFileRows(text)[0]).filter((row) => row !== undefined);
    if (first.length === 0) return 0;
    if (!first.every((row) => this.texts.some((t) => t.includes(row.at ?? "")))) return null;
    const { rows, missing } = await this.compare(texts);
    return missing ? null : rows;
  }
}

/** The text of each raw file of `base` in `dir`, in roll order, but for the names `skip` says. */
export async function rawTexts(dir: string, base: string, skip = (_name: string) => false): Promise<string[]> {
  const out: string[] = [];
  for (const name of await rolledFiles(dir, base)) if (!skip(name)) out.push(await rawText(dir, name));
  return out;
}

const rawText = (dir: string, name: string): Promise<string> =>
  fs.readFile(path.join(dir, name), "utf8").catch((err: unknown) => Promise.reject(unreadableArchiveFile(dir, name, err)));

/**
 * How many times each row is in these files. A row is its cells that hold
 * something, under their column names in one order, so one in a file whose columns
 * were widened reads as the same. A day's sound is 50 MB, so the server takes other
 * work as this goes.
 */
async function rowCounts(texts: string[], exact: boolean): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const text of texts) {
    const [header = [], ...rows] = parseRows(text);
    if (exact && completeRowsEnd(text) < text.length) rows.push([text.slice(completeRowsEnd(text))]);
    const columns = [...header.entries()].sort(([, a], [, b]) => (a < b ? -1 : 1));
    for (const [at, row] of rows.entries()) {
      if (at % 20_000 === 0) await ioTurn();
      const key = JSON.stringify(exact ? [header, row] : columns.flatMap(([i, name]) => (row[i] ? [name, row[i]] : [])));
      out.set(key, (out.get(key) ?? 0) + 1);
    }
  }
  return out;
}

/**
 * The rows of one raw file's text, keyed by its header; none for a file with
 * no rows. Keyed by the file's own column names, so a row has no prototype for
 * one to reach, and every column is kept, __proto__ and constructor included:
 * a merge import writes this server's file back from its rows, so a column left
 * out here would be gone from disk. What turns
 * a column into a key of a stored record decides for itself (rebuildSplItems
 * passes those two names over: an import refuses a record holding either).
 */
export function archiveFileRows(text: string): ArchiveRow[] {
  const [header, ...rows] = parseRows(text);
  if (!header) return [];
  return rows.map((r) => {
    const rec: ArchiveRow = Object.create(null);
    const cells = cellsUnder(header, r);
    header.forEach((h, idx) => (rec[h] = cells[idx]));
    return rec;
  });
}

/**
 * Rows in time order. Shared so the timing rebuild and the baptism replay order
 * rows identically.
 *
 * Stable, and a row whose stamp cannot be read takes the time of the readable
 * row before it as given (the very start, when there is none), so it stays
 * beside the rows it was written among: a `finish` whose stamp was torn still
 * closes its own session rather than whichever is open at the end. One key per
 * row is what makes the order total. A comparator answering 0 whenever either
 * stamp was unreadable is not transitive, and the engine's sort then put such a
 * row, and rows around it, wherever its algorithm happened to.
 */
export function rowsByTime<T extends ArchiveRow>(rows: T[]): T[] {
  let last = -Infinity;
  const keyed = rows.map((row) => {
    const t = Date.parse(row.at ?? "");
    if (Number.isFinite(t)) last = t;
    return { row, t: last };
  });
  // Compared, not subtracted: two rows before any readable stamp are both -Infinity.
  keyed.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return keyed.map((k) => k.row);
}

/**
 * A raw row's `at`, or null when it cannot be read as a time. Every rebuild
 * checks a stamp here before it goes into a record: taken as it was, an
 * unreadable one (a torn line, two lines glued together) became an item's start
 * or end, or a baptism session's finish, and every reader of that record then
 * placed it nowhere.
 */
export function readableStamp(at: string | undefined): string | null {
  return at !== undefined && Number.isFinite(Date.parse(at)) ? at : null;
}

/** The rolled filenames actually present for one source, in roll order. Throws
 *  a StoreReadError when the directory is there and cannot be listed: a merge
 *  moves what this names, so it must not answer "none". */
export async function rolledFiles(dir: string, base: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (!isNotFound(err)) throw unreadableArchiveFile(dir, "", err);
    return [];
  }
  return names
    .filter((n) => isRawFile(n, base))
    .sort((a, b) => rollIndex(a, base) - rollIndex(b, base));
}

/** Whether this names one of `base`'s files: `spl.csv`, `spl.2.csv`. */
export const isRawFile = (name: string, base: string): boolean => name.startsWith(base) && /^(\.\d+)?\.csv$/.test(name.slice(base.length));

/** A raw file's number: `spl.csv` is 1, `spl.101.csv` is 101. */
export function rollIndex(name: string, base: string): number {
  if (name === `${base}.csv`) return 1;
  return Number(name.slice(base.length + 1, -4)) || 0;
}

/** The failure for one raw file, or with no name its directory. Named by the
 *  service folder rather than a path: the message reaches a LAN response. */
export function unreadableArchiveFile(dir: string, name: string, err: unknown): StoreReadError {
  const folder = `archive folder ${path.basename(dir)}`;
  return new StoreReadError(name ? `${name} in ${folder}` : `The ${folder}`, err);
}

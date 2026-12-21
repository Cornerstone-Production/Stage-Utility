// archive-rows.ts — reading a service's raw CSVs back as rows.
//
// One source's rows may be spread across rolled files (`spl.csv`, `spl.2.csv`, …)
// when a meter changed its column set mid-service — see csv-appender.ts. Every
// reader of the raw layer walks the roll: rebuild and the history merge.

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { StoreReadError } from "../data-store.js";
import { isNotFound } from "../errors.js";
import { parseRows } from "../csv.js";
import { isSafeFieldName } from "../safe-key.js";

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
 * than answering from the rest: a merge removes the source directory after
 * moving what this returned.
 */
export async function readArchiveRows(dir: string, base: string): Promise<ArchiveRow[] | null> {
  const out: ArchiveRow[] = [];
  let found = false;
  // Every rolled file that is there, not a walk that stops at the first
  // missing number: a gap (`spl.csv` absent while `spl.2.csv` exists, or a
  // file the appender passed over) must not hide the rows after it, or a
  // merge would delete them with the source directory.
  for (const name of await rolledFiles(dir, base)) {
    let text: string;
    try {
      text = await fs.readFile(path.join(dir, name), "utf8");
    } catch (err) {
      if (isNotFound(err)) continue; // removed since the listing
      throw unreadableArchiveFile(dir, name, err);
    }
    found = true;
    const rows = parseRows(text);
    if (rows.length < 2) continue;
    const header = rows[0];
    // Keyed by the file's own column names, so a row has no prototype for one
    // to reach. A column named __proto__ or constructor is passed over as
    // well: Rebuild writes a metric record per column into the stored item,
    // and an import refuses a record holding either name.
    const columns = header.flatMap((h, idx) => (isSafeFieldName(h) ? [[h, idx] as const] : []));
    for (const r of rows.slice(1)) {
      const rec: ArchiveRow = Object.create(null);
      for (const [h, idx] of columns) rec[h] = r[idx] ?? "";
      out.push(rec);
    }
  }
  return found ? out : null;
}

/**
 * Stable sort; an unparseable stamp stays beside its neighbours. Shared so the
 * timing rebuild and the baptism replay order rows identically.
 */
export function rowsByTime<T extends ArchiveRow>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const ta = Date.parse(a.at ?? "");
    const tb = Date.parse(b.at ?? "");
    if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 0;
    return ta - tb;
  });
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
 *  removes what this names, so it must not answer "none". */
export async function rolledFiles(dir: string, base: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if (!isNotFound(err)) throw unreadableArchiveFile(dir, "", err);
    return [];
  }
  const rolled = new RegExp(`^${base}\\.\\d+\\.csv$`);
  return names
    .filter((n) => n === `${base}.csv` || rolled.test(n))
    .sort((a, b) => rollIndex(a, base) - rollIndex(b, base));
}

function rollIndex(name: string, base: string): number {
  if (name === `${base}.csv`) return 1;
  return Number(name.slice(base.length + 1, -4)) || 0;
}

/** The failure for one raw file, or with no name its directory. Named by the
 *  service folder rather than a path: the message reaches a LAN response. */
export function unreadableArchiveFile(dir: string, name: string, err: unknown): StoreReadError {
  const folder = `archive folder ${path.basename(dir)}`;
  return new StoreReadError(name ? `${name} in ${folder}` : `The ${folder}`, err);
}

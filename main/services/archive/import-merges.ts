// import-merges.ts: an archive import and this server's History merges. An archive
// taken before a merge still holds the recording it took away (A) beside the one it
// went into (T), and what an import does about that is decided here, by reading rows.

import { errorMessage } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";
import type { ArchiveServiceMeta } from "./archive-bundle.js";
import { serviceDirPath } from "./archive-paths.js";
import { ARCHIVE_SOURCES, isRawFile, RawRows, rawTexts, rollIndex } from "./archive-rows.js";
import type { UnpackedArchive } from "./archive-unzip.js";
import { mergedInto } from "./merge-marks.js";
import * as path from "node:path";

/** The services with a record here, as localServices lists them. */
export type ServicesHere = ReadonlyMap<string, { serviceDate: string; label: string | null }>;

/** Why a service that is not here is left out, and the recording here that has it. */
export interface HeldInAnother {
  reason: "merged";
  into: { serviceKey: string; label: string | null };
  /** How many of its readings in the archive `into` does not hold; null when that is not known. */
  notHere: number | null;
}

/** Each of an archive's services that a merge on this server took away (mergedInto). */
export async function heldInAnother(services: ArchiveServiceMeta[], files: UnpackedArchive, here: ServicesHere, merging: ReadonlySet<string>): Promise<Map<string, HeldInAnother>> {
  const out = new Map<string, HeldInAnother>();
  for (const s of services) {
    if (here.has(s.serviceKey) || out.has(s.serviceKey)) continue;
    const target = await mergedInto(s.serviceKey, (key) => here.has(key));
    if (!target) continue;
    const { serviceDate, label } = here.get(target.serviceKey)!;
    // Part-way through a merge of its own, the target's rows are in two folders.
    const notHere = merging.has(target.serviceKey) ? null : await readingsNotIn(target.serviceKey, serviceDate, s, files);
    out.set(s.serviceKey, { reason: "merged", into: { serviceKey: target.serviceKey, label }, notHere });
  }
  return out;
}

/** How many of the archive's readings of `s` this recording's raw files lack; null, and said, when one cannot be read. */
async function readingsNotIn(serviceKey: string, serviceDate: string, s: ArchiveServiceMeta, files: UnpackedArchive): Promise<number | null> {
  try {
    let missing = 0;
    for (const base of ARCHIVE_SOURCES) {
      const theirs = await archivedTexts(s, files, base);
      if (theirs.length > 0) missing += (await new RawRows(await rawTexts(serviceDirPath(serviceKey, serviceDate), base)).compare(theirs)).missing;
    }
    return missing;
  } catch (err) {
    console.warn(`[archive] import: could not compare the archive's ${scrub(s.serviceKey)} with ${scrub(serviceKey)}: ${scrubCause(errorMessage(err))}`);
    return null;
  }
}

/**
 * The one recording of its date here that has every row of this numbered file already,
 * for a service here: its rows are here under another name or, merged on the server the
 * archive is from and not on this one, in another recording. Null when none has, and for
 * any other file. `writtenOver`: a file this import puts the archive's own over, so its
 * rows are not counted on to stay. Throws when a file here cannot be read.
 */
export async function rowsAlreadyIn(name: string, s: ArchiveServiceMeta, files: UnpackedArchive, here: ServicesHere, writtenOver = (_serviceKey: string, _name: string) => false): Promise<string | null> {
  const base = ARCHIVE_SOURCES.find((b) => isRawFile(path.basename(name), b));
  if (!base || rollIndex(path.basename(name), base) === 1 || !here.has(s.serviceKey)) return null;
  const text = new TextDecoder().decode(await files.read(name));
  for (const [key, { serviceDate }] of here) {
    if (serviceDate !== s.serviceDate) continue;
    if (await new RawRows(await rawTexts(serviceDirPath(key, serviceDate), base, (file) => writtenOver(key, file))).holds([text])) return key;
  }
  return null;
}

/** The text of each raw file of `base` the archive holds for `s`. */
async function archivedTexts(s: ArchiveServiceMeta, files: UnpackedArchive, base: string): Promise<string[]> {
  const out: string[] = [];
  if (s.dir === null) return out;
  for (const name of files.names()) {
    if (name.startsWith(`archive/${s.dir}/`) && isRawFile(path.basename(name), base)) out.push(new TextDecoder().decode(await files.read(name)));
  }
  return out;
}

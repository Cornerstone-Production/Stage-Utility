// import-merges.ts: what an import does about this server's History merges. An archive
// taken before one still holds the recording it took away (A) beside its target (T).

import * as path from "node:path";

import { errorMessage } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";
import type { ArchiveServiceMeta } from "./archive-bundle.js";
import { serviceDirPath } from "./archive-paths.js";
import { ARCHIVE_SOURCES, isRawFile, RawRows, rawTexts, rollIndex } from "./archive-rows.js";
import type { UnpackedArchive } from "./archive-unzip.js";
import { mergedInto } from "./merge-marks.js";
import { FIRST_MERGED, type ServiceCtx } from "./sample-archive.js";

export type ServicesHere = ReadonlyMap<string, { serviceDate: string; label: string | null }>;

/** Why a service that is not here is left out: the recording here that it went into. */
export interface HeldInAnother {
  reason: "merged";
  into: { serviceKey: string; label: string | null };
  /** How many of its readings in the archive `into` does not hold; null when that is not known. */
  notHere: number | null;
}

/** Each of an archive's services that a merge on this server took away (mergedInto). */
export async function heldInAnother(services: ArchiveServiceMeta[], files: UnpackedArchive, here: ServicesHere, merging: ReadonlySet<string>) {
  const out = new Map<string, HeldInAnother & { serviceKey: string; serviceDate: string; label: string | null }>();
  for (const s of services) {
    if (out.has(s.serviceKey)) continue;
    const target = (await mergedInto(s.serviceKey, (key) => here.has(key)))?.serviceKey;
    if (!target) continue;
    const { serviceDate, label } = here.get(target)!;
    // Part-way through a merge of its own, the target's rows are in two folders.
    const notHere = merging.has(target) ? null : await countNotIn(serviceDirPath(target, serviceDate), s, files).catch((err: unknown) => {
      console.warn(`[archive] import: could not compare the archive's ${scrub(s.serviceKey)} with ${scrub(target)}: ${scrubCause(errorMessage(err))}`);
      return null;
    });
    const service = { serviceKey: s.serviceKey, serviceDate: s.serviceDate, label: s.label ?? null };
    out.set(s.serviceKey, { ...service, reason: "merged", into: { serviceKey: target, label }, notHere });
  }
  return out;
}

/** How many of the raw rows the archive holds for `s` are not in the folder `dir`, counting copies. */
async function countNotIn(dir: string, s: ArchiveServiceMeta, files: UnpackedArchive): Promise<number> {
  let count = 0;
  for (const base of ARCHIVE_SOURCES) {
    const names = [...files.names()].filter((name) => name.startsWith(`archive/${s.dir}/`) && isRawFile(path.basename(name), base));
    if (names.length === 0) continue;
    const theirs = await Promise.all(names.map(async (name) => new TextDecoder().decode(await files.read(name))));
    const ours = new RawRows(await rawTexts(dir, base));
    count += (await ours.compare(theirs)).missing;
  }
  return count;
}

/** Whether the archive has a raw file of this name for this service. */
export type InArchive = (serviceKey: string, name: string) => boolean;

/** For each recording a merge here took away, those it led to (finishedMerges). */
type Merges = ReadonlyMap<string, ServiceCtx[]>;

/** Whether a merge moved this raw file in, and the archive has none of its name: an import may set it aside. */
const isMergedIn = (serviceKey: string, name: string, base: string, inArchive: InArchive): boolean => rollIndex(name, base) >= FIRST_MERGED && !inArchive(serviceKey, name);

/**
 * The one recording of its date here that has every row of this numbered file of a service
 * here, under any name. Null when none has, and for any other file. Not counted: a file this
 * import replaces (`writtenOver`), whose rows may not stay, and one a merge moved out of this
 * very service, whose rows are its own. Throws when a file here cannot be read.
 */
export async function rowsAlreadyIn(
  name: string, s: ArchiveServiceMeta, files: UnpackedArchive, here: ServicesHere, merges: Merges, inArchive: InArchive,
  writtenOver = (_serviceKey: string, _name: string) => false,
): Promise<string | null> {
  const leaf = path.basename(name);
  const base = ARCHIVE_SOURCES.find((b) => isRawFile(leaf, b));
  if (!base || rollIndex(leaf, base) === 1 || !here.has(s.serviceKey)) return null;
  const text = new TextDecoder().decode(await files.read(name));
  for (const [key, { serviceDate }] of here) {
    if (serviceDate !== s.serviceDate) continue;
    const cameFromIt = merges.get(s.serviceKey)?.some((into) => into.serviceKey === key);
    const skip = (file: string) => writtenOver(key, file) || (cameFromIt === true && isMergedIn(key, file, base, inArchive));
    const ours = new RawRows(await rawTexts(serviceDirPath(key, serviceDate), base, skip));
    if (await ours.holds([text])) return key;
  }
  return null;
}

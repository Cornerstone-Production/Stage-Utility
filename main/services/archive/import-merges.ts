// import-merges.ts: what an import does about this server's History merges. An archive
// taken before one still holds the recording it took away (A) beside its target (T).

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { errorMessage } from "../errors.js";
import { fileExists } from "../file-exists.js";
import { replyText } from "../reply-error.js";
import { scrub, scrubCause } from "../scrub.js";
import { syncDirectory } from "../write-queue.js";
import type { ArchiveServiceMeta } from "./archive-bundle.js";
import { archiveRoot, serviceDirPath } from "./archive-paths.js";
import { ARCHIVE_SOURCES, isRawFile, RawRows, rawTexts, rolledFiles, rollIndex } from "./archive-rows.js";
import type { UnpackedArchive } from "./archive-unzip.js";
import { finishedMerges, mergedInto, setMark } from "./merge-marks.js";
import { FIRST_MERGED, holdLimits, sampleArchive, syncRows } from "./sample-archive.js";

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
    const theirs = await archivedTexts(s, files, base);
    if (theirs.length === 0) continue;
    const ours = new RawRows(await rawTexts(dir, base));
    count += (await ours.compare(theirs)).missing;
  }
  return count;
}

/** The text of each raw file of `base` the archive holds for `s`. */
async function archivedTexts(s: ArchiveServiceMeta, files: UnpackedArchive, base: string): Promise<string[]> {
  const names = [...files.names()].filter((name) => name.startsWith(`archive/${s.dir}/`) && isRawFile(path.basename(name), base));
  return Promise.all(names.map(async (name) => new TextDecoder().decode(await files.read(name))));
}

/**
 * The one recording of its date here that has every row of this numbered file of a service
 * here, under any name. Null when none has, and for any other file. `writtenOver`: a file this
 * import replaces, so its rows may not stay. Throws when a file here cannot be read.
 */
export async function rowsAlreadyIn(
  name: string, s: ArchiveServiceMeta, files: UnpackedArchive, here: ServicesHere,
  writtenOver = (_serviceKey: string, _name: string) => false,
): Promise<string | null> {
  const leaf = path.basename(name);
  const base = ARCHIVE_SOURCES.find((b) => isRawFile(leaf, b));
  if (!base || rollIndex(leaf, base) === 1 || !here.has(s.serviceKey)) return null;
  const text = new TextDecoder().decode(await files.read(name));
  for (const [key, { serviceDate }] of here) {
    if (serviceDate !== s.serviceDate) continue;
    const ours = new RawRows(await rawTexts(serviceDirPath(key, serviceDate), base, (file) => writtenOver(key, file)));
    if (await ours.holds([text])) return key;
  }
  return null;
}

/** A merged-in raw file (`<folder>/spl.101.csv`) an import kept in a recording it set to the archive's. */
export interface MergedFileKept {
  file: string;
  serviceKey: string;
  label: string | null;
  /** How many of its rows are in a recording that came back too, so may show twice; null when not known. */
  twice: number | null;
  reason: string;
}

/** A merged-in file that is not removed yet, and not said to be kept. */
interface MergedFile extends Omit<MergedFileKept, "reason"> {
  /** The merged-away recordings it may be from, here or not. */
  from: string[];
  text: string;
  /** The one of them that came back with every row of it. */
  holder: string | null;
}

const dirOf = (s: ArchiveServiceMeta) => serviceDirPath(s.serviceKey, s.serviceDate);

/**
 * THE ONE STEP THAT DELETES A RAW FILE. Setting T to the archive's leaves the files a
 * merge had moved into it, whose rows are A's again. Such a file goes only when finished
 * marks lead from A to T, both are here as the archive has them (`asArchived`), and A's
 * own files, synced and read back, hold every row of all the files that lean on them,
 * added together: two could each lean on one copy. A's own are those this step cannot
 * take. All are held from the read to the removal. Any other file stays, and is returned.
 * A mark goes last, once no file left could still be its source's.
 */
export async function removeMergedFiles(asArchived: ReadonlyMap<string, ArchiveServiceMeta>, inArchive: (serviceKey: string, name: string) => boolean): Promise<MergedFileKept[]> {
  /** Each merged-away recording, with itself first and then those its marks lead to. */
  const chains = new Map([...(await finishedMerges())].map(([key, into]) => [key, [key, ...into.map((t) => t.serviceKey)]]));
  const kept: MergedFileKept[] = [];
  /** The recordings whose marks stay: a file left may be from one, or have come through it. */
  const needed = new Set<string>();
  const need = (from: string[]) => from.flatMap((key) => chains.get(key)!).forEach((key) => needed.add(key));

  for (const base of ARCHIVE_SOURCES) {
    /** A file this step may take: so never one whose rows are counted on. */
    const mayGo = (s: ArchiveServiceMeta, name: string) => rollIndex(name, base) >= FIRST_MERGED && !inArchive(s.serviceKey, name);
    const open = new Set<MergedFile>();
    const keep = (f: MergedFile, reason: string) => {
      if (!open.delete(f)) return; // said already, when the work was stopped
      kept.push({ file: f.file, serviceKey: f.serviceKey, label: f.label, twice: f.twice, reason });
      console.warn(`[archive] import: kept ${scrub(f.file)}, which a merge here had moved in and the archive does not have: ${scrub(reason, 400)}`);
      need(f.from);
    };

    for (const s of asArchived.values()) {
      const from = [...chains.keys()].filter((key) => key !== s.serviceKey && chains.get(key)!.includes(s.serviceKey));
      let names: string[] = [];
      try {
        names = await rolledFiles(dirOf(s), base);
      } catch (err) {
        console.warn(`[archive] import: could not look for files a merge here had moved into ${scrub(s.serviceKey)}: ${scrubCause(errorMessage(err))}`);
        need(from);
      }
      // With each of them still merged away, its rows are nowhere else.
      const nowhereElse = from.length > 0 && !(await Promise.all(from.map((key) => mergedInto(key)))).includes(null);
      for (const name of names.filter((n) => mayGo(s, n))) {
        const file = path.relative(archiveRoot(), path.join(dirOf(s), name));
        open.add({ file, serviceKey: s.serviceKey, label: s.label ?? null, twice: nowhereElse ? 0 : null, from, text: "", holder: null });
      }
    }

    const back = [...asArchived.values()].filter((a) => [...open].some((f) => f.from.includes(a.serviceKey)));
    const folders = [...[...open].map((f) => path.dirname(f.file)), ...back.map((a) => path.basename(dirOf(a)))];
    const compareAndRemove = async () => {
      const own = new Map<string, RawRows>();
      for (const a of back) {
        await syncRows(dirOf(a), base);
        own.set(a.serviceKey, new RawRows(await rawTexts(dirOf(a), base, (name) => mayGo(a, name)), true));
      }
      for (const f of open) {
        const doubt = await findHolder(f, own);
        if (doubt) keep(f, doubt);
      }
      for (const [key, rows] of own) {
        const files = [...open].filter((f) => f.holder === key);
        const { missing } = await rows.compare(files.map((f) => f.text));
        for (const f of files) {
          if (missing > 0) keep(f, `${key} has its rows, but not a copy for each such file`);
          else await removeFile(f, key, open);
        }
      }
    };
    try {
      await sampleArchive.withHold(folders, compareAndRemove, { stoppedMessage: "the disk was too slow to answer", startBy: Date.now() + holdLimits.importServiceMs });
    } catch (err) {
      for (const f of open) keep(f, `it could not be compared or removed, so import the archive again: ${replyText(errorMessage(err))}`);
    }
  }

  for (const [key, chain] of chains) if (!needed.has(key)) await dropMark(key, chain, asArchived);
  return kept;
}

/**
 * Read this file and look for its rows in the own rows of each recording that came back:
 * sets its `holder` and `twice`, and takes off `from` each that has none of them. Returns
 * why it stays when none has every row, else null.
 */
async function findHolder(f: MergedFile, own: ReadonlyMap<string, RawRows>): Promise<string | null> {
  f.text = await fs.readFile(path.join(archiveRoot(), f.file), "utf8");
  const cameBack = f.from.filter((key) => own.has(key));
  for (const key of cameBack) {
    const { rows, missing } = await own.get(key)!.compare([f.text]);
    const found = rows - missing;
    f.twice = Math.max(f.twice ?? 0, found);
    if (found > 0 && missing === 0) f.holder ??= key;
    // With no row of it, that one is not where it came from. One that is not here may be.
    if (found === 0) f.from = f.from.filter((k) => k !== key);
  }
  if (f.holder) return null;
  if (cameBack.length === 0) return "which recording it came from is not known, or not here as the archive has it";
  return `not every row of it is in ${[...own.keys()].join(", ")}; ${f.twice} may show twice`;
}

/** Remove this file, whose every row is in `holder`. Inside the hold. */
async function removeFile(f: MergedFile, holder: string, open: Set<MergedFile>): Promise<void> {
  const file = path.join(archiveRoot(), f.file);
  sampleArchive.beginWrite(file);
  await fs.rm(file);
  open.delete(f); // before endWrite, which throws when the deadline passed meanwhile
  sampleArchive.endWrite();
  console.log(`[archive] import: removed ${scrub(f.file)} (${scrub(f.twice)} rows), which a merge here had moved in: every row of it is in ${scrub(holder)}, which came back.`);
}

/** Forget the merge that took `key` away, if all of `chain` is here as the archive has it. Their folders are synced first. */
async function dropMark(key: string, chain: string[], asArchived: ReadonlyMap<string, ArchiveServiceMeta>): Promise<void> {
  const recordings = chain.flatMap((k) => asArchived.get(k) ?? []);
  if (recordings.length < chain.length) return;
  try {
    for (const s of recordings) if (await fileExists(dirOf(s))) await syncDirectory(dirOf(s));
    await setMark(key, () => undefined);
  } catch (err) {
    console.warn(`[archive] import: ${scrub(key)} came back, but the mark of its merge could not be dropped until the next import of this archive: ${scrubCause(errorMessage(err))}`);
  }
}

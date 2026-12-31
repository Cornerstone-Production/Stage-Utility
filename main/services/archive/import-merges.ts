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
import { archiveRoot, serviceDirName, serviceDirPath } from "./archive-paths.js";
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
    const target = out.has(s.serviceKey) ? null : (await mergedInto(s.serviceKey, (key) => here.has(key)))?.serviceKey;
    if (!target) continue;
    // Part-way through a merge of its own, the target's rows are in two folders.
    let notHere = merging.has(target) ? null : 0;
    try {
      for (const base of notHere === null ? [] : ARCHIVE_SOURCES) {
        const theirs = await archivedTexts(s, files, base);
        if (theirs.length > 0) notHere! += (await new RawRows(await rawTexts(serviceDirPath(target, here.get(target)!.serviceDate), base)).compare(theirs)).missing;
      }
    } catch (err) {
      notHere = null;
      console.warn(`[archive] import: could not compare the archive's ${scrub(s.serviceKey)} with ${scrub(target)}: ${scrubCause(errorMessage(err))}`);
    }
    out.set(s.serviceKey, { serviceKey: s.serviceKey, serviceDate: s.serviceDate, label: s.label ?? null, reason: "merged", into: { serviceKey: target, label: here.get(target)!.label }, notHere });
  }
  return out;
}

/**
 * The one recording of its date here that has every row of this numbered file of a
 * service here already, under another name or as another recording. Null when none has,
 * and for any other file. `writtenOver`: a file this import replaces, so its rows are not
 * counted on to stay. Throws when a file here cannot be read.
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

/** A merged-in raw file (`<folder>/spl.101.csv`) an import kept in a recording it set to the archive's. */
export interface MergedFileKept {
  file: string;
  serviceKey: string;
  label: string | null;
  /** How many of its rows are in a recording that came back too, so may show twice; null when not known. */
  twice: number | null;
  reason: string;
}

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
  const merges = await finishedMerges();
  const out: MergedFileKept[] = [];
  const needed = new Set<string>(); // whose marks stay: these, and those they lead through
  const need = (from: string[]) => from.forEach((key) => [key, ...merges.get(key)!.map((t) => t.serviceKey)].forEach((at) => needed.add(at)));
  const folderOf = (s: ArchiveServiceMeta) => serviceDirName(s.serviceKey, s.serviceDate);
  const dirOf = (s: ArchiveServiceMeta) => path.join(archiveRoot(), folderOf(s));
  for (const base of ARCHIVE_SOURCES) {
    const isExtra = (s: ArchiveServiceMeta, name: string) => rollIndex(name, base) >= FIRST_MERGED && !inArchive(s.serviceKey, name);
    /** Each file not settled yet; `from`: the merged-away recordings it may be from, here or not; `holder`: the one that came back with every row of it. */
    const open: (Omit<MergedFileKept, "reason"> & { folder: string; from: string[]; text: string; holder?: string })[] = [];
    for (const s of asArchived.values()) {
      const from = [...merges.keys()].filter((key) => merges.get(key)!.some((t) => t.serviceKey === s.serviceKey));
      const names = await rolledFiles(dirOf(s), base).catch((err: unknown) => {
        console.warn(`[archive] import: could not look for files a merge here had moved into ${scrub(s.serviceKey)}: ${scrubCause(errorMessage(err))}`);
        return need(from), [];
      });
      for (const name of names.filter((n) => isExtra(s, n))) {
        open.push({ file: path.join(folderOf(s), name), serviceKey: s.serviceKey, label: s.label ?? null, twice: null, folder: folderOf(s), from, text: "" });
      }
    }
    const keep = (f: (typeof open)[number], reason: string) => {
      if (!open.includes(f)) return; // said already, when the work was stopped
      open.splice(open.indexOf(f), 1);
      out.push({ file: f.file, serviceKey: f.serviceKey, label: f.label, twice: f.twice, reason });
      console.warn(`[archive] import: kept ${scrub(f.file)}, which a merge here had moved in and the archive does not have: ${scrub(reason, 400)}`);
      need(f.from);
    };
    const back = [...asArchived.values()].filter((a) => open.some((f) => f.from.includes(a.serviceKey)));
    try {
      await sampleArchive.withHold([...open.map((f) => f.folder), ...back.map(folderOf)], async () => {
        const own = new Map<string, RawRows>();
        for (const a of back) {
          await syncRows(dirOf(a), base);
          own.set(a.serviceKey, new RawRows(await rawTexts(dirOf(a), base, (name) => isExtra(a, name)), true));
        }
        for (const f of [...open]) {
          f.text = await fs.readFile(path.join(archiveRoot(), f.file), "utf8");
          for (const key of f.from.filter((k) => own.has(k))) {
            const { rows, missing } = await own.get(key)!.compare([f.text]);
            f.twice = Math.max(f.twice ?? 0, rows - missing);
            if (rows > 0 && missing === 0) f.holder ??= key;
            // With no row of it, that one is not where it came from. One that is not here may be.
            if (rows === missing) f.from = f.from.filter((k) => k !== key);
          }
          if (!f.holder) keep(f, f.twice === null ? "which recording it came from is not known, or not here as the archive has it" : `not every row of it is in ${[...own.keys()].join(", ")}; ${f.twice} may show twice`);
        }
        for (const [key, rows] of own) {
          const files = open.filter((f) => f.holder === key);
          if ((await rows.compare(files.map((f) => f.text))).missing > 0) for (const f of files) keep(f, `${key} has its rows, but not a copy for each such file`);
          else for (const f of files) {
            sampleArchive.beginWrite(path.join(archiveRoot(), f.file));
            await fs.rm(path.join(archiveRoot(), f.file));
            open.splice(open.indexOf(f), 1);
            sampleArchive.endWrite();
            console.log(`[archive] import: removed ${scrub(f.file)} (${scrub(f.twice)} rows), which a merge here had moved in: every row of it is in ${scrub(key)}, which came back.`);
          }
        }
      }, { stoppedMessage: "the disk was too slow to answer", startBy: Date.now() + holdLimits.importServiceMs });
    } catch (err) {
      for (const f of [...open]) keep(f, `it could not be compared or removed, so import the archive again: ${replyText(errorMessage(err))}`);
    }
  }
  for (const [key, into] of merges) {
    const all = [key, ...into.map((t) => t.serviceKey)].map((k) => asArchived.get(k));
    if (!needed.has(key) && !all.includes(undefined)) try {
      for (const s of all) if (await fileExists(dirOf(s!))) await syncDirectory(dirOf(s!));
      await setMark(key, () => undefined);
    } catch (err) {
      console.warn(`[archive] import: ${scrub(key)} came back, but the mark of its merge could not be dropped until the next import of this archive: ${scrubCause(errorMessage(err))}`);
    }
  }
  return out;
}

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

/**
 * Each of an archive's services that a merge on this server took away (mergedInto).
 * `isArchives`: whether a service here has the archive's records.
 */
export async function heldInAnother(
  services: ArchiveServiceMeta[], files: UnpackedArchive, here: ServicesHere, merging: ReadonlySet<string>,
  isArchives: (serviceKey: string) => boolean, inArchive: InArchive,
) {
  const chains = await mergeChains();
  const out = new Map<string, HeldInAnother & { serviceKey: string; serviceDate: string; label: string | null }>();
  for (const s of services) {
    if (out.has(s.serviceKey)) continue;
    const target = (await mergedInto(s.serviceKey, (key) => here.has(key)))?.serviceKey;
    if (!target) continue;
    // An import that brought it back can stop before it drops the mark. With its record then
    // deleted in History, the mark alone would keep it out for good.
    const into = chains.get(s.serviceKey)!.slice(1).filter((key) => here.has(key));
    if (await holdNothingMerged(into, here, merging, isArchives, inArchive)) continue;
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

/**
 * Whether each of these services is as the archive has it, with no merged-in file beside:
 * then nothing that was merged into them is in them any more. No while a folder does not list.
 */
async function holdNothingMerged(
  keys: string[], here: ServicesHere, merging: ReadonlySet<string>, isArchives: (serviceKey: string) => boolean, inArchive: InArchive,
): Promise<boolean> {
  for (const key of keys) {
    if (merging.has(key) || !isArchives(key)) return false;
    for (const base of ARCHIVE_SOURCES) {
      const names = await rolledFiles(serviceDirPath(key, here.get(key)!.serviceDate), base).catch((err: unknown) => {
        console.warn(`[archive] import: could not look for files a merge here had moved into ${scrub(key)}: ${scrubCause(errorMessage(err))}`);
        return null;
      });
      if (!names || names.some((name) => rollIndex(name, base) >= FIRST_MERGED && !inArchive(key, name))) return false;
    }
  }
  return true;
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

/** A merged-in raw file (`<folder>/spl.101.csv`) an import looked at, in a recording it set to the archive's. */
interface MergedIn {
  file: string;
  serviceKey: string;
  label: string | null;
}

/** One it removed: an extra copy. */
export interface MergedFileRemoved extends MergedIn {
  rows: number;
  /** The recording that came back, whose own files have every row of it. */
  heldBy: { serviceKey: string; label: string | null };
}

/** One it kept. */
export interface MergedFileKept extends MergedIn {
  /** How many of its rows are in a recording that came back too, so may show twice; null when not known. */
  twice: number | null;
  why: Doubt["why"];
  /** `why` in full, as the log has it. */
  reason: string;
}

/**
 * Why a merged-in file stays:
 * - `own-rows`: the recording it is from has some of its rows, not all.
 * - `one-copy`: several files lean on rows that recording has once.
 * - `other-rows`: none of its rows is in a recording that came back.
 * - `nowhere-else`: the recording it is from is not here, so its rows are in this one alone.
 * - `unknown`: no recording here as the archive has it is one it may be from.
 * - `failed`: it, or the folder it is in, could not be listed, read or removed.
 */
interface Doubt {
  why: "own-rows" | "one-copy" | "other-rows" | "nowhere-else" | "unknown" | "failed";
  reason: string;
}

/** A merged-in file, and what `decide` found. */
interface Candidate extends MergedIn {
  twice: number | null;
  /** The merged-away recordings it may be from, here or not. */
  from: string[];
  text: string;
  /** The one of them that came back with every row of it. */
  holder: string | null;
  /** Why it stays; null when it may go. */
  doubt: Doubt | null;
}

/** The recordings here that are as the archive has them, by key. */
export type AsArchived = ReadonlyMap<string, ArchiveServiceMeta>;
/** Whether the archive has a raw file of this name for this recording. */
export type InArchive = (serviceKey: string, name: string) => boolean;
/** Each merged-away recording, with itself first and then those its marks lead to. */
type Chains = ReadonlyMap<string, string[]>;

const dirOf = (s: ArchiveServiceMeta) => serviceDirPath(s.serviceKey, s.serviceDate);

const mergeChains = async (): Promise<Chains> =>
  new Map([...(await finishedMerges())].map(([key, into]) => [key, [key, ...into.map((t) => t.serviceKey)]]));

/** The merged-in files of one kind (`base`) the archive does not have, not decided on yet. */
interface Candidates {
  base: string;
  files: Candidate[];
  /** The recordings that came back and that one of these may be from. */
  back: ArchiveServiceMeta[];
  /** A file that may be removed: so never one whose rows are counted on. */
  mayGo: (s: ArchiveServiceMeta, name: string) => boolean;
  /** The recordings whose folder could not be listed. */
  unlisted: { service: ArchiveServiceMeta; from: string[]; err: unknown }[];
}

async function findCandidates(base: string, chains: Chains, asArchived: AsArchived, inArchive: InArchive): Promise<Candidates> {
  const mayGo = (s: ArchiveServiceMeta, name: string) => rollIndex(name, base) >= FIRST_MERGED && !inArchive(s.serviceKey, name);
  const files: Candidate[] = [];
  const unlisted: Candidates["unlisted"] = [];
  for (const s of asArchived.values()) {
    const from = [...chains.keys()].filter((key) => key !== s.serviceKey && chains.get(key)!.includes(s.serviceKey));
    let names: string[];
    try {
      names = await rolledFiles(dirOf(s), base);
    } catch (err) {
      unlisted.push({ service: s, from, err });
      continue;
    }
    // With each of them still merged away, its rows are nowhere else.
    const nowhereElse = from.length > 0 && !(await Promise.all(from.map((key) => mergedInto(key)))).includes(null);
    for (const name of names.filter((n) => mayGo(s, n))) {
      const file = path.relative(archiveRoot(), path.join(dirOf(s), name));
      files.push({ file, serviceKey: s.serviceKey, label: s.label ?? null, twice: nowhereElse ? 0 : null, from, text: "", holder: null, doubt: null });
    }
  }
  const back = [...asArchived.values()].filter((a) => files.some((f) => f.from.includes(a.serviceKey)));
  return { base, files, back, mayGo, unlisted };
}

/**
 * THE ONE DECISION on which of these files are extra copies, for the look before an
 * import and for the removal: one goes only when the own files of a recording that came
 * back (`back`) hold every row of all the files that lean on them, added together, as
 * two could each lean on one copy. Its own files are those that may not go. Sets each
 * file's `doubt`: null is the only yes. Reads the disk as it is now and changes nothing
 * on it; throws when a file does not read, and then none of them may go.
 */
async function decide({ base, files, back, mayGo }: Candidates): Promise<void> {
  const own = new Map<string, RawRows>();
  for (const a of back) own.set(a.serviceKey, new RawRows(await rawTexts(dirOf(a), base, (name) => mayGo(a, name)), true));
  for (const f of files) f.doubt = await findHolder(f, own);
  for (const [key, rows] of own) {
    const leaning = files.filter((f) => f.holder === key);
    const { missing } = await rows.compare(leaning.map((f) => f.text));
    if (missing === 0) continue;
    for (const f of leaning) f.doubt = { why: "one-copy", reason: `${key} has its rows, but not a copy for each such file` };
  }
}

/**
 * Read this file and look for its rows in the own rows of each recording that came back:
 * sets its `holder` and `twice`, and takes off `from` each that has none of them. Returns
 * why it stays when none has every row, else null.
 */
async function findHolder(f: Candidate, own: ReadonlyMap<string, RawRows>): Promise<Doubt | null> {
  const cameBack = f.from.filter((key) => own.has(key));
  if (cameBack.length === 0) {
    const reason = "which recording it came from is not known, or not here as the archive has it";
    return { why: f.twice === 0 ? "nowhere-else" : "unknown", reason };
  }
  f.text = await fs.readFile(path.join(archiveRoot(), f.file), "utf8");
  const withRows: string[] = [];
  for (const key of cameBack) {
    const { rows, missing } = await own.get(key)!.compare([f.text]);
    const found = rows - missing;
    f.twice = Math.max(f.twice ?? 0, found);
    if (found > 0) withRows.push(key);
    if (found > 0 && missing === 0) f.holder ??= key;
  }
  // With no row of it, that one is not where it came from. One that is not here may be.
  f.from = f.from.filter((key) => !own.has(key) || withRows.includes(key));
  if (f.holder) return null;
  if (withRows.length === 0) return { why: "other-rows", reason: `no row of it is in ${cameBack.join(", ")}` };
  return { why: "own-rows", reason: `not every row of it is in ${withRows.join(", ")}; ${f.twice} may show twice` };
}

/**
 * How many recordings hold an extra copy that an import of this archive would remove as
 * things are. Only a look: it holds nothing and writes nothing, and a removal decides
 * again. It reads a file only where a merge's mark joins two recordings of `asArchived`.
 */
export async function countExtraCopies(asArchived: AsArchived, inArchive: InArchive): Promise<number> {
  const chains = await mergeChains();
  const joined = [...chains.values()].filter(([key, ...into]) => asArchived.has(key!) && into.some((k) => asArchived.has(k))).flat();
  const near = new Map([...asArchived].filter(([key]) => joined.includes(key)));
  const recordings = new Set<string>();
  for (const base of ARCHIVE_SOURCES) {
    const found = await findCandidates(base, chains, near, inArchive);
    for (const { service, err } of found.unlisted) sayUnlisted(service, err);
    try {
      await decide(found);
    } catch (err) {
      console.warn(`[archive] import: could not tell which ${base} files are extra copies: ${scrubCause(errorMessage(err))}`);
      continue;
    }
    for (const f of found.files) if (!f.doubt) recordings.add(f.serviceKey);
  }
  return recordings.size;
}

const sayUnlisted = (s: ArchiveServiceMeta, err: unknown) =>
  console.warn(`[archive] import: could not look for files a merge here had moved into ${scrub(s.serviceKey)}: ${scrubCause(errorMessage(err))}`);

/**
 * THE ONE STEP THAT DELETES A RAW FILE. Setting T to the archive's leaves the files a
 * merge had moved into it, whose rows are A's again. Such a file goes only when finished
 * marks lead from A to T, both are here as the archive has them (`asArchived`), and
 * `decide` says so of A's own files, synced and read back. All are held from the read to
 * the removal. Any other file stays, and is returned with why.
 * A mark goes last, once no file left could still be its source's.
 */
export async function removeMergedFiles(asArchived: AsArchived, inArchive: InArchive): Promise<{ removed: MergedFileRemoved[]; kept: MergedFileKept[] }> {
  const chains = await mergeChains();
  const removed: MergedFileRemoved[] = [];
  const kept: MergedFileKept[] = [];
  /** The recordings whose marks stay: a file left may be from one, or have come through it. */
  const needed = new Set<string>();
  const need = (from: string[]) => from.flatMap((key) => chains.get(key)!).forEach((key) => needed.add(key));

  for (const base of ARCHIVE_SOURCES) {
    const found = await findCandidates(base, chains, asArchived, inArchive);
    for (const { service, from, err } of found.unlisted) {
      need(from);
      const file = path.basename(dirOf(service));
      if (kept.some((k) => k.file === file)) continue; // said for another kind of reading
      sayUnlisted(service, err);
      const reason = `its folder could not be listed, so import the archive again: ${replyText(errorMessage(err))}`;
      kept.push({ file, serviceKey: service.serviceKey, label: service.label ?? null, twice: null, why: "failed", reason });
    }

    const open = new Set(found.files);
    const keep = (f: Candidate, { why, reason }: Doubt) => {
      if (!open.delete(f)) return; // said already, when the work was stopped
      kept.push({ file: f.file, serviceKey: f.serviceKey, label: f.label, twice: f.twice, why, reason });
      console.warn(`[archive] import: kept ${scrub(f.file)}, which a merge here had moved in and the archive does not have: ${scrub(reason, 400)}`);
      need(f.from);
    };
    const decideAndRemove = async () => {
      for (const a of found.back) await syncRows(dirOf(a), base);
      await decide(found);
      for (const f of found.files) {
        if (f.doubt) {
          keep(f, f.doubt);
          continue;
        }
        const file = path.join(archiveRoot(), f.file);
        const holder = asArchived.get(f.holder!)!;
        sampleArchive.beginWrite(file);
        await fs.rm(file);
        open.delete(f); // before endWrite, which may stop the work: what is open then is said to be kept
        removed.push({ file: f.file, serviceKey: f.serviceKey, label: f.label, rows: f.twice!, heldBy: { serviceKey: holder.serviceKey, label: holder.label ?? null } });
        sampleArchive.endWrite();
        console.log(`[archive] import: removed ${scrub(f.file)} (${scrub(f.twice)} rows), which a merge here had moved in: every row of it is in ${scrub(holder.serviceKey)}, which came back.`);
      }
    };
    const folders = [...found.files.map((f) => path.dirname(f.file)), ...found.back.map((a) => path.basename(dirOf(a)))];
    try {
      await sampleArchive.withHold(folders, decideAndRemove, { stoppedMessage: "the disk was too slow to answer", startBy: Date.now() + holdLimits.importServiceMs });
    } catch (err) {
      const reason = `it could not be compared or removed, so import the archive again: ${replyText(errorMessage(err))}`;
      for (const f of open) keep(f, { why: "failed", reason });
    }
  }

  for (const [key, chain] of chains) if (!needed.has(key)) await dropMark(key, chain, asArchived);
  return { removed, kept };
}

/** Forget the merge that took `key` away, if all of `chain` is here as the archive has it. Their folders are synced first. */
async function dropMark(key: string, chain: string[], asArchived: AsArchived): Promise<void> {
  const recordings = chain.flatMap((k) => asArchived.get(k) ?? []);
  if (recordings.length < chain.length) return;
  try {
    for (const s of recordings) if (await fileExists(dirOf(s))) await syncDirectory(dirOf(s));
    await setMark(key, () => undefined);
  } catch (err) {
    console.warn(`[archive] import: ${scrub(key)} came back, but the mark of its merge could not be dropped until the next import of this archive: ${scrubCause(errorMessage(err))}`);
  }
}

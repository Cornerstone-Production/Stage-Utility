// import-merges.ts: what an import does about this server's History merges. An archive
// taken before one still holds the recording it took away (A) beside its target (T).
// And what it does with raw files that a deleted recording left (setLeftoverAside).

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { completeRowsEnd } from "../csv.js";
import { errorMessage } from "../errors.js";
import { scrub, scrubCause } from "../scrub.js";
import { syncDirectory } from "../write-queue.js";
import type { ArchiveServiceMeta } from "./archive-bundle.js";
import { archiveRoot, serviceDirPath, setAsideDir } from "./archive-paths.js";
import { ARCHIVE_SOURCES, isRawFile, RawRows, rawTexts, rolledFiles, rollIndex } from "./archive-rows.js";
import type { UnpackedArchive } from "./archive-unzip.js";
import { hasRecord, mergedInto, setMark, type FinishedMerges } from "./merge-marks.js";
import { FIRST_MERGED, holdLimits, sampleArchive, taken, type ServiceCtx } from "./sample-archive.js";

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

/** Whether a merge moved this raw file in, and the archive has none of its name: an import may set it aside. */
const isMergedIn = (serviceKey: string, name: string, base: string, inArchive: InArchive): boolean => rollIndex(name, base) >= FIRST_MERGED && !inArchive(serviceKey, name);

/**
 * The one recording of its date here that has every row of this numbered file of a service
 * here, under any name. Null when none has, and for any other file. Not counted: a file this
 * import replaces (`writtenOver`), whose rows may not stay, and one a merge moved out of this
 * very service, whose rows are its own. Throws when a file here cannot be read.
 */
export async function rowsAlreadyIn(
  name: string, s: ArchiveServiceMeta, files: UnpackedArchive, here: ServicesHere, merges: FinishedMerges, inArchive: InArchive,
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

/** A raw file a merge had moved into a service (`<folder>/spl.101.csv`), left there by an import that set the service to the archive's, which has none of that name. */
export interface MergedFileLeft {
  file: string;
  serviceKey: string;
  label: string | null;
  /** How many of its rows are in a service that is back too. */
  twice: number;
}

/** One moved out of the archive, to `to` under the data folder: every row of it is in the service it came from, which is back. */
export interface MergedFileSetAside extends Omit<MergedFileLeft, "twice"> {
  to: string;
  rows: number;
  heldBy: { serviceKey: string; label: string | null };
}

/** One left in the folder of a service with no record here, as a delete leaves it, moved out before the archive's file of that name was written. `lacking` of its rows are not in that file, and may be nowhere else. */
export interface LeftoverSetAside extends Omit<MergedFileLeft, "twice"> {
  to: string;
  rows: number;
  lacking: number;
}

const dirOf = (s: ServiceCtx) => serviceDirPath(s.serviceKey, s.serviceDate);
const dataFolder = () => path.dirname(archiveRoot());

/** What one import does with the files merges had moved into the services it sets to the archive's. */
export class MergedInFiles {
  readonly setAside: MergedFileSetAside[] = [];
  readonly left: MergedFileLeft[] = [];

  constructor(
    private readonly services: ArchiveServiceMeta[],
    private readonly merges: FinishedMerges,
    private readonly inArchive: InArchive,
  ) {}

  /** How many merges led on from this service. An import writes the one with more first, so each before those it went into. */
  steps(serviceKey: string): number {
    return this.merges.get(serviceKey)?.length ?? 0;
  }

  /** The services in the archive that merges led from into this one. None that marks going round lead back to: it may not be written yet. */
  sourcesOf(serviceKey: string): ArchiveServiceMeta[] {
    return this.services.filter((s) => this.steps(s.serviceKey) > this.steps(serviceKey) && this.merges.get(s.serviceKey)?.some((into) => into.serviceKey === serviceKey));
  }

  /** Where files of a service that comes back can be without a record that holds it: what its merges led to, when that is gone or an import has set it back since. */
  leftIn(serviceKey: string, here: ServicesHere): ArchiveServiceMeta[] {
    return (this.merges.get(serviceKey) ?? []).filter((t) => !t.stands || !here.has(t.serviceKey)).map((t) => ({ ...t, label: here.get(t.serviceKey)?.label ?? null, dir: null }));
  }

  /**
   * Move each merged-in file of `t` out of the archive when a service that is back has every
   * row of it, and forget the merges once no such file is left. Before the records of `t` are
   * written: until they are the archive's, the same import does what is left of this again.
   * `coming`: this is the turn of that one source, new here and its raw files written, and its records come last.
   * Throws when a file could not be read, moved or synced.
   */
  async settle(t: ArchiveServiceMeta, coming?: ArchiveServiceMeta): Promise<void> {
    const sources = coming ? [coming] : this.sourcesOf(t.serviceKey);
    if (sources.length === 0 && (await this.mergedInto(t)).length === 0) return;
    const back: ArchiveServiceMeta[] = [];
    for (const s of sources) if (s === coming || (await hasRecord(s.serviceKey))) back.push(s);
    const left: MergedFileLeft[] = [];
    const work = async () => {
      if (await taken(archiveRoot())) await syncDirectory(archiveRoot()); // the folder of one that is back, before another copy of its rows leaves
      for (const base of ARCHIVE_SOURCES) left.push(...(await this.settleKind(t, base, back, coming !== undefined)));
      await syncAside(t);
      for (const s of back) {
        // Whatever its rows, a merged-in file still there may be from `s`.
        const there = await Promise.all(this.merges.get(s.serviceKey)!.map((into) => this.mergedInto(into)));
        if (there.flat().length === 0) await setMark(s.serviceKey, () => undefined);
      }
    };
    await sampleArchive.withHold([path.basename(dirOf(t))], work, {
      stoppedMessage: "the disk was too slow to answer",
      startBy: Date.now() + holdLimits.importServiceMs,
    });
    this.left.push(...left);
  }

  /** The same for its files of one kind; returns those it left, or of them (`sharedOnly`) those with a row of `back`: another may be of a merge that stands. */
  private async settleKind(t: ArchiveServiceMeta, base: string, back: ArchiveServiceMeta[], sharedOnly: boolean): Promise<MergedFileLeft[]> {
    const left: MergedFileLeft[] = [];
    const names = await this.mergedInto(t, [base]);
    if (names.length === 0) return left;
    const files: { name: string; text: string; rows: number; twice: number; holder: ArchiveServiceMeta | null }[] = [];
    for (const name of names) files.push({ name, text: await fs.readFile(path.join(dirOf(t), name), "utf8"), rows: 0, twice: 0, holder: null });

    for (const s of back) {
      // Not the files merged into it: those may be set aside in turn.
      const own = new RawRows(await rawTexts(dirOf(s), base, (name) => isMergedIn(s.serviceKey, name, base, this.inArchive)));
      const leaning: typeof files = [];
      for (const f of files) {
        const { rows, missing } = await own.compare([f.text]);
        f.rows = rows;
        f.twice = Math.max(f.twice, rows - missing);
        if (!f.holder && rows > 0 && missing === 0) leaning.push(f);
      }
      // Together, and with those set aside before: two files could each lean on one copy.
      const texts = leaning.map((f) => f.text);
      const before = this.setAside.filter((f) => f.heldBy.serviceKey === s.serviceKey && isRawFile(path.basename(f.file), base));
      for (const f of before) texts.push(await fs.readFile(path.join(dataFolder(), f.to), "utf8"));
      if (await own.holds(texts)) for (const f of leaning) f.holder = s;
    }

    for (const { name, rows, twice, holder } of files) {
      const mergedIn = { file: path.relative(archiveRoot(), path.join(dirOf(t), name)), serviceKey: t.serviceKey, label: t.label ?? null };
      if (!holder && sharedOnly && twice === 0) continue;
      if (!holder) {
        left.push({ ...mergedIn, twice });
        console.warn(`[archive] import: left ${scrub(mergedIn.file)} where it is, which a merge had moved in: no service it is known to be from is back with a copy of each row in it. ${scrub(twice)} of its rows are in one that is, and may show twice.`);
        continue;
      }
      const to = await moveAside(t, name, name, `which a merge had moved in: all ${scrub(rows)} rows of it are in ${scrub(holder.serviceKey)}, which is back.`);
      this.setAside.push({ ...mergedIn, to, rows, heldBy: { serviceKey: holder.serviceKey, label: holder.label ?? null } });
      sampleArchive.endWrite();
    }
    return left;
  }

  /** The files that merges moved into this service, and the archive has none of the name of. */
  private async mergedInto(s: ServiceCtx, bases: readonly string[] = ARCHIVE_SOURCES): Promise<string[]> {
    const names = bases.map(async (base) => (await rolledFiles(dirOf(s), base)).filter((name) => isMergedIn(s.serviceKey, name, base, this.inArchive)));
    return (await Promise.all(names)).flat();
  }
}

/**
 * Before the archive's raw file `name` is written over the one a service with no record here
 * has: move that one out of the archive, and add it to `out`, when it holds a row the other
 * lacks, counting copies. Not joined: rows an older version had merged in would come back twice.
 * Throws when the file here cannot be read, moved or synced.
 */
export async function setLeftoverAside(name: string, s: ArchiveServiceMeta, files: UnpackedArchive, out: LeftoverSetAside[]): Promise<void> {
  const leaf = path.basename(name);
  const base = ARCHIVE_SOURCES.find((b) => isRawFile(leaf, b));
  if (!base) return;
  const theirs = new TextDecoder().decode(await files.read(name));
  const here = (await rawTexts(dirOf(s), base, (other) => other !== leaf)).join("");
  let { rows, missing: lacking } = await new RawRows([theirs]).compare([here]);
  // No reader takes a last row cut short, and after a quote left open that is all that follows.
  const cut = here.slice(completeRowsEnd(here));
  if (cut.trim() !== "" && !theirs.endsWith(cut)) [rows, lacking] = [rows + 1, lacking + 1];
  if (lacking === 0) return;
  const why = `left here by a service with no record: ${scrub(lacking)} of its ${scrub(rows)} rows are not in the archive's file, and no other recording is known to have them.`;
  const to = await moveAside(s, leaf, `only-copy.${leaf}`, why);
  out.push({ file: path.relative(archiveRoot(), path.join(dirOf(s), leaf)), serviceKey: s.serviceKey, label: s.label ?? null, to, rows, lacking });
  await syncAside(s);
}

/** Move this raw file of `s` out of the archive, as `as` or a free name like it. Returns where, under the data folder. */
async function moveAside(s: ServiceCtx, name: string, as: string, why: string): Promise<string> {
  const from = path.join(dirOf(s), name);
  const to = await freePath(setAsideDir(s.serviceKey, s.serviceDate), as);
  const shown = path.relative(dataFolder(), to);
  await fs.mkdir(path.dirname(to), { recursive: true });
  // Said before the move: a stop right after it leaves the line.
  console.log(`[archive] import: setting ${scrub(path.relative(archiveRoot(), from))} aside as ${scrub(shown)}, ${why}`);
  sampleArchive.beginWrite(from);
  await fs.rename(from, to);
  return shown;
}

/** The folders files of `s` moved between, the new names first: a power cut between the two leaves both, never neither. */
async function syncAside(s: ServiceCtx): Promise<void> {
  const aside = setAsideDir(s.serviceKey, s.serviceDate);
  for (const dir of [aside, path.dirname(aside), dataFolder(), dirOf(s)]) if (await taken(dir)) await syncDirectory(dir);
}

/** `name` in `dir`, or when that is taken `spl.101-2.csv`, `spl.101-3.csv`: a rename replaces what is there. */
async function freePath(dir: string, name: string): Promise<string> {
  const { name: stem, ext } = path.parse(name);
  let to = path.join(dir, name);
  for (let n = 2; await taken(to); n++) to = path.join(dir, `${stem}-${n}${ext}`);
  return to;
}

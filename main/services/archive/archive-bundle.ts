// archive-bundle.ts — the data archive: export, inspect, import.
//
// Separate from the config snapshot on purpose: that bundle excludes history
// (restoring it onto another box would fabricate services), while this one exists
// to rebuild your own. Two bundles, two file names, two importers; handing one to
// the other is refused by name.
//
// Import merges and never overwrites: a serviceKey already here is skipped and
// reported. See `importArchive` for the ordering that keeps a corrupt file from
// leaving half a year behind.

import { errorMessage, isNotFound } from "../errors.js";
import { replyText } from "../reply-error.js";
import { canonicalJson } from "../canonical-json.js";
import { scrub, scrubCause, scrubError } from "../scrub.js";
import { describeRemoved, NOT_APPLIED_BECAUSE, REMOVED_LINE_MAX, removedCorrections, type RemovedCorrection } from "../history-item-times.js";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { pkgVersion } from "../app-version.js";

import { strToU8 } from "fflate";

import { getUserDataPath } from "../app-paths.js";
import { attendanceStore } from "../attendance-store.js";
import { attendanceRecorder } from "../attendance-recorder.js";
import { clockOf, zonedDateKey } from "../app-timezone.js";
import { baptismStore } from "../baptism-store.js";
import { serviceTimelineStore } from "../service-timeline-store.js";
import { splHistoryStore } from "../spl-history-store.js";
import type { BaptismSession, ServiceAttendance, ServiceSplHistory, ServiceTimeline } from "../../types/stage.js";
import { StoreReadError } from "../data-store.js";
import { archiveRoot, isInside, serviceDirName } from "./archive-paths.js";
import { unreadableArchiveFile } from "./archive-rows.js";
import {
  ARCHIVE_UNZIP_LIMITS,
  ArchiveRefusedError,
  ArchiveScratchError,
  dropScratch,
  makeScratch,
  refuseArchive,
  scratchFailed,
  unzipBounded,
  type UnpackedArchive,
} from "./archive-unzip.js";
import { packZip } from "./archive-zip.js";
import {
  baptismSessions,
  keyedRecords,
  manifestFault,
  type Checked,
  type KeyedStoreFile,
  type KeyedStoreRecord,
  type Flagged,
} from "./archive-check.js";
import { atomicWrite, isWriteTempName } from "../write-queue.js";
import { fileExists } from "../file-exists.js";
import { HoldStoppedError, holdLimits, sampleArchive } from "./sample-archive.js";
import {
  asArchiveImport,
  assertSaved,
  heldByRecorder,
  inTurn,
  recordingOpen,
  type RecordingOpen,
} from "../history-edit.js";
import { heldInAnother, MergedInFiles, rowsAlreadyIn, setLeftoverAside, type HeldInAnother, type InArchive, type LeftoverSetAside, type MergedFileLeft, type MergedFileSetAside } from "./import-merges.js";
import { finishedMerges, markRecordsSet, partWayMerges, partWayServices } from "./merge-marks.js";
import { closeOpenRecords, repairArrivedRecords } from "../reconcile-records.js";
import { encodeRow, parseRows } from "../csv.js";
import {
  mergeAttendanceRecord,
  mergeCsv,
  mergeSplRecord,
  correctionsTheRecordTakes,
  mergeTimelineRecord,
  sameCorrection,
} from "./merge-records.js";

export const ARCHIVE_KIND = "stage-utility-archive";
export const ARCHIVE_VERSION = 1;

/** Records keyed by serviceKey — the shape the bundle has always used, kept stable
 *  across the move to per-service files so old archives still import. */
function byKey<T extends { serviceKey: string }>(records: T[]): Record<string, T> {
  return Object.fromEntries(records.map((r) => [r.serviceKey, r]));
}

export interface ArchiveServiceMeta {
  serviceKey: string;
  serviceDate: string;
  /** Plan title, so a readout can name the service rather than show a PCO id triple. */
  label?: string | null;
  /** Raw directory inside the zip, or null when the service predates the archive. */
  dir: string | null;
}

export interface ArchiveManifest {
  kind: typeof ARCHIVE_KIND;
  version: number;
  appVersion: string;
  createdAt: string;
  services: ArchiveServiceMeta[];
}

export interface ImportPlan {
  manifest: ArchiveManifest;
  /** Not on this box at all — imported. */
  newServices: ArchiveServiceMeta[];
  /** Here already and the archive's copy matches — nothing to do, not worth a decision. */
  identicalServices: ArchiveServiceMeta[];
  /** Here already but the two copies disagree — the only case worth asking about. */
  differingServices: ArchiveServiceMeta[];
  /** Services an import would leave out, though it would write something of
   *  them: each as in the import's `leftOut`. `inEveryMode` is true for
   *  one left out whatever the choice (a new service, one with baptism
   *  sessions this machine lacks, or an identical one missing a raw file here);
   *  false for one that only differs (not left out under skip) and for one
   *  merged away here whose target Replace sets back (not under replace). */
  openServices: (LeftOutService & { inEveryMode: boolean })[];
  /** Identical services, not open, missing a raw file here that the archive
   *  holds (a raw write that failed): an import in any mode brings each in. */
  identicalMissingFiles: number;
  newBaptismSessions: number;
}

/**
 * A service an import left out because its recording is open (recordingOpen), or
 * because a merge of it is part-way (`merging`: its rows are in two folders, and an
 * import would add them again) or took it away here (`merged`): none of its records,
 * raw files or baptism sessions were written.
 * `newBaptismSessions` counts the archive's sessions of it this machine does
 * not have, which are left out with it. A taper carries when the service ended
 * and when the people count stops sampling it (ISO), so the panel can say when
 * to import again.
 */
export type LeftOutService = {
  serviceKey: string;
  serviceDate: string;
  label: string | null;
  newBaptismSessions: number;
} & ({ reason: Exclude<RecordingOpen, "taper"> | "merging" } | { reason: "taper"; endedAt: string; countingUntil: string } | HeldInAnother);

/** `s` as a left-out entry if it is one of `merging` (partWayServices) or its recording is open now (recordingOpen), else null. Synchronous: no await between the check and a hold. */
function openEntry(s: ArchiveServiceMeta, newBaptismSessions: number, merging: ReadonlySet<string>): LeftOutService | null {
  const reason = merging.has(s.serviceKey) ? "merging" : recordingOpen(s.serviceKey);
  if (!reason) return null;
  const base = { serviceKey: s.serviceKey, serviceDate: s.serviceDate, label: s.label ?? null, newBaptismSessions };
  if (reason !== "taper") return { ...base, reason };
  const taper = attendanceRecorder.taper();
  if (taper?.serviceKey === s.serviceKey) return { ...base, reason, endedAt: taper.endedAt, countingUntil: taper.until };
  // Sampling, but no taper to name: the taper ended in the millisecond between
  // the two reads, or the attendance record is sampled with no end at all.
  // Asked again, the first is no longer open (or open for another reason), and
  // the second is a recording by another name. Never thrown: earlier services
  // may already be written.
  const again = recordingOpen(s.serviceKey);
  if (!again) return null;
  return { ...base, reason: again === "taper" ? "recording" : again };
}

/**
 * The services the archive's fresh baptism sessions belong to: the manifest's
 * entry, or for a key it does not list, one named from the session. A session
 * with no serviceKey belongs to none and is added as it always was.
 */
function sessionServices(sessions: BaptismSession[], services: ArchiveServiceMeta[]): ArchiveServiceMeta[] {
  const byKey = new Map(services.map((s) => [s.serviceKey, s]));
  const out = new Map<string, ArchiveServiceMeta>();
  for (const x of sessions) {
    const key = x.serviceKey;
    if (!key || out.has(key)) continue;
    const ms = Date.parse(x.startedAt);
    out.set(key, byKey.get(key) ?? { serviceKey: key, serviceDate: Number.isFinite(ms) ? zonedDateKey(ms) : "", label: x.title ?? null, dir: null });
  }
  return [...out.values()];
}

/** The recording here that has every row of this raw file of `s` in the archive already, or null (rowsAlreadyIn). */
type HolderOf = (name: string, s: ArchiveServiceMeta) => Promise<string | null>;

const archiveHas = (services: ArchiveServiceMeta[], files: UnpackedArchive): InArchive => {
  const names = new Set(files.names());
  return (serviceKey, name) => services.some((s) => s.serviceKey === serviceKey && names.has(`archive/${s.dir}/${name}`));
};

/** Whether the archive holds a raw file of `s` this machine does not have, nor its rows (`holderOf`): what an identical service takes. */
async function lacksARawFile(files: Bundle["files"], s: ArchiveServiceMeta, holderOf: HolderOf): Promise<boolean> {
  if (!s.dir) return false;
  const dirName = serviceDirName(s.serviceKey, s.serviceDate);
  for (const name of files.names()) {
    if (!name.startsWith(`archive/${s.dir}/`)) continue;
    const dest = rawDestination(name, dirName, true);
    // One that cannot be compared is lacking: the import tries it, and says why it could not.
    if (dest && !(await fileExists(dest)) && !(await holderOf(name, s).catch(() => null))) return true;
  }
  return false;
}

/** What to do with a service this box already has.
 *  - skip    keep what is here, ignore the archive's copy (the default)
 *  - merge   fill the gaps: take what is missing, never overwrite what is here
 *  - replace discard the local copy entirely in favour of the archive's */
export const SERVICE_DISPOSITIONS = ["skip", "merge", "replace"] as const;
export type ServiceDisposition = (typeof SERVICE_DISPOSITIONS)[number];

export interface ImportResult {
  added: string[];
  skipped: string[];
  merged: string[];
  replaced: string[];
  /** Services it would have written something of (records, raw files or
   *  baptism sessions) and left out, each with why. In none of the four lists
   *  above. */
  leftOut: LeftOutService[];
  baptismSessionsAdded: number;
  /** Raw archive files this import could not write, with the reason: a failure
   *  here must not abort the import, which goes on to the records, nor be
   *  invisible. `stopped` marks a file left out because the import stopped at
   *  its deadline (IMPORT_STOPPED), not because its write failed. `keptHere`
   *  marks a failed write over a file this machine already had, which keeps
   *  its own copy; one without it is missing here. Empty on a clean import. */
  rawFilesFailed: { file: string; reason: string; stopped?: true; keptHere?: true }[];
  /** Raw files a merge had moved into a service this import set to the archive's: those it moved out of the archive, their rows being back in the service they came from, and those it left. */
  mergedFilesSetAside: MergedFileSetAside[];
  mergedFilesLeft: MergedFileLeft[];
  /** Raw files of a service new here that it moved out of the archive rather than write over: each has rows the archive's file lacks. */
  leftoversSetAside: LeftoverSetAside[];
  /** Readers that could not be told of rows recorded while the import held a
   *  folder and written when it let go, as `<folder> (<source>)`, each on an
   *  [archive] line. The import is done; a page showing such a service may be
   *  out of date until reloaded. Empty on a clean import. */
  readersNotTold: string[];
  /** Services it would have added, merged or replaced that a stop left without raw
   *  files, or whose merged-in files could not be settled: their records were not
   *  written, so importing again in the same mode redoes each whole. In none of the four lists above. */
  stoppedServices: string[];
  /**
   * Records and baptism sessions written as they came although their fields
   * are not what the store keeps (archive-check.ts), each with its first such
   * field. Empty on a clean import.
   */
  recordsFlagged: Flagged[];
  /** Attendance samples a merge left out because they were not readings. */
  samplesLeftOut: { serviceKey: string; count: number }[];
  /** The archive's item time corrections the import did not keep, per service,
   *  in any mode: one that did not fit the record it would land on (see
   *  correctionsTheRecordTakes), or lost to this machine's own. Empty on a clean import. */
  itemTimeEditsDropped: { serviceKey: string; runs: string[]; corrections: RemovedCorrection[] }[];
  /** This machine's own corrections an imported record no longer takes, same shape. */
  ownItemTimeEditsDropped: { serviceKey: string; runs: string[]; corrections: RemovedCorrection[] }[];
  /** Why the check of a record's corrections after the import closed it could not run or save, else null. */
  itemTimeEditsCheckFailed: string | null;
  /**
   * Imported services whose records a boot-time close had left half-closed,
   * repaired by the boot repair's rule (see repairBootCloseGaps), which ran at
   * boot before these records were here. `gapRepairFailed` holds the reason
   * when the repair could not run, or the services it could not save.
   */
  gapsRepaired: string[];
  gapRepairFailed: string | null;
  /**
   * Imported services whose records came still open (exported mid-service),
   * closed at their last witness as the boot reconcile closes an orphan, unless
   * a recorder here is writing them. `openCloseFailed` holds the reason when
   * the close could not finish; the next start closes what is left.
   */
  openRecordsClosed: string[];
  openCloseFailed: string | null;
  /**
   * Services this import added or touched that, as they now stand here, hold
   * sound-level readings and nothing else: no timeline and no attendance
   * record, the two History lists a service by. The readings are kept; the
   * service does not appear in History, so the import says so.
   */
  splOnlyServices: string[];
  /** Services already here and identical whose missing raw files this import
   *  brought in (identicalMissingFiles in the preview). In none of added,
   *  merged or replaced: their records were not written. */
  filled: string[];
}

/** serviceKey → date + a human label, for everything this box knows about. The three
 *  keyed stores are unioned: a service may have SPL but no attendance, or vice versa.
 *
 *  Strict, here and in localRecordsByKey: a service whose record could not be
 *  read is not absent. Taken for absent, an export left it out, and an import
 *  took it for new and replaced its record and raw files with the archive's. */
async function localServices(): Promise<Map<string, { serviceDate: string; label: string | null }>> {
  const out = new Map<string, { serviceDate: string; label: string | null }>();
  const put = (r: { serviceKey: string; serviceDate: string; planTitle?: string | null }) => {
    const prev = out.get(r.serviceKey);
    out.set(r.serviceKey, { serviceDate: r.serviceDate, label: prev?.label ?? r.planTitle ?? null });
  };
  for (const r of await splHistoryStore.listStrict()) put(r);
  for (const r of await attendanceStore.listStrict()) put(r);
  for (const r of await serviceTimelineStore.listStrict()) put(r);
  return out;
}

async function readDirInto(root: string, prefix: string, into: Map<string, Uint8Array>): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    // No archive dir yet is fine; one that cannot be listed fails the export
    // rather than leaving every raw file out of it.
    if (isNotFound(err)) return;
    throw unreadableArchiveFile(root, "", err);
  }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      await readDirInto(full, `${prefix}${e.name}/`, into);
      continue;
    }
    // atomicWrite's scratch file: a recorder is mid-write, and the rename can
    // take it away before we read it. The finished file is read on its own name.
    if (isWriteTempName(e.name)) continue;
    try {
      into.set(`${prefix}${e.name}`, await fs.readFile(full));
    } catch (err) {
      throw unreadableArchiveFile(root, e.name, err);
    }
  }
}

export async function buildArchive(): Promise<Uint8Array> {
  return (await exportArchive()).zip;
}

/**
 * The archive, and what an import of it would flag or refuse, each also on an
 * [archive] line. Never refused here: a backup with a damaged record in it is
 * still the best copy there is, and the operator hears about the record now
 * rather than on the day they restore from it.
 */
export async function exportArchive(): Promise<{ zip: Uint8Array; findings: string[] }> {
  let packed!: () => void;
  const { files, merges } = await inTurn(
    "an archive export",
    async () => {
      await packing;
      const read = { files: await readForExport(), merges: await partWayFindings() };
      packing = new Promise((resolve) => (packed = resolve));
      return read;
    },
    true,
  );
  try {
    const findings = [...(await exportFindings(files)), ...merges];
    for (const f of findings) console.warn(`[archive] export: ${scrub(f, 600)}`);
    return { zip: await packZip(files), findings };
  } finally {
    packed();
  }
}

/** What an export says of a merge that is part-way: it is packed as it stands, and never refused. */
const partWayFindings = (): Promise<string[]> =>
  partWayMerges().then(
    (all) => all.map((m) => `it was taken with the merge of ${m.source.serviceKey} into ${m.target.serviceKey} part-way: each row is in it once, under one of the two`),
    (err: unknown) => [`it may hold a merge that is part-way: ${errorMessage(err)}`],
  );

/**
 * The export being packed. It holds every file it read, so the next reads nothing
 * until it is done, and waits for that in its turn: one behind a read that never
 * returns is then refused by the turn's own limit.
 */
let packing: Promise<void> = Promise.resolve();

/**
 * Every file of an export. In turn with the History changes: beside a merge, the
 * rows it was moving were in neither folder as this read them, or a file it had
 * listed was gone. Its turn is the reads alone: packing touches no record.
 */
async function readForExport(): Promise<Map<string, Uint8Array>> {
  // A Map: entry names come from file names on disk, which an import wrote.
  const files = new Map<string, Uint8Array>();
  await readDirInto(archiveRoot(), "archive/", files);

  // Built from the stores, not read off disk, so the bundle format does not
  // depend on how the stores lay themselves out.
  const encode = (v: unknown) => strToU8(JSON.stringify(v, null, 2));
  files.set("stores/spl-history.json", encode({ services: byKey((await splHistoryStore.listStrict()).map((r) => splHistoryStore.asStored(r))) }));
  files.set("stores/attendance-history.json", encode({ services: byKey(await attendanceStore.listStrict()) }));
  // RAW records, with `itemTimeEdits` rather than the times they resolve to: this
  // bundle round-trips into the store, and baking a correction into the items
  // would make it permanent. The History workbook exports effective times; it is
  // a report, not a backup.
  files.set("stores/service-timeline.json", encode({ services: byKey((await serviceTimelineStore.listStrict()).map((r) => serviceTimelineStore.asStored(r))) }));
  try {
    files.set("stores/baptism.json", await fs.readFile(path.join(getUserDataPath(), "baptism.json")));
  } catch (err) {
    if (!isNotFound(err)) throw new StoreReadError("baptism.json", err); // else nothing recorded yet
  }

  const local = await localServices();
  const services: ArchiveServiceMeta[] = [...local.entries()]
    .map(([serviceKey, { serviceDate, label }]) => {
      const dir = serviceDirName(serviceKey, serviceDate);
      const hasRaw = [...files.keys()].some((n) => n.startsWith(`archive/${dir}/`));
      return { serviceKey, serviceDate, label, dir: hasRaw ? dir : null };
    })
    // String(): a record's serviceDate is stored as it came, and may not be text.
    .sort((a, b) => String(a.serviceDate).localeCompare(String(b.serviceDate)) || a.serviceKey.localeCompare(b.serviceKey));

  const manifest: ArchiveManifest = {
    kind: ARCHIVE_KIND,
    version: ARCHIVE_VERSION,
    appVersion: pkgVersion(),
    createdAt: new Date().toISOString(),
    services,
  };
  files.set("manifest.json", strToU8(JSON.stringify(manifest, null, 2)));
  return files;
}

/**
 * What importing these files would flag or refuse: the file count, the bytes
 * each file and all of them unpack to, and every record's check. Not the
 * ratio cap (the tightest real file packs about 34 to 1 against 100), and not
 * the 128 MB upload cap, which a heavy install's 104 MB archive stays under.
 * The server takes other work between one store and the next.
 */
async function exportFindings(files: Map<string, Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  const entries = files.size;
  if (entries > ARCHIVE_UNZIP_LIMITS.entries) {
    out.push(`it holds ${entries} files, and an import refuses more than ${ARCHIVE_UNZIP_LIMITS.entries}`);
  }
  let total = 0;
  for (const [name, bytes] of files) {
    total += bytes.length;
    if (bytes.length > ARCHIVE_UNZIP_LIMITS.entry) {
      out.push(`${name} is ${bytes.length} bytes unpacked, and an import refuses a file over ${ARCHIVE_UNZIP_LIMITS.entry} bytes`);
    }
  }
  if (total > ARCHIVE_UNZIP_LIMITS.total) {
    out.push(`it is ${total} bytes unpacked, and an import refuses more than ${ARCHIVE_UNZIP_LIMITS.total}`);
  }
  const parse = (name: string): unknown => {
    const raw = files.get(`stores/${name}`);
    if (!raw) return null;
    try {
      return JSON.parse(new TextDecoder().decode(raw));
    } catch {
      out.push(`${name} is unreadable, and an import would refuse it`);
      return null;
    }
  };
  const take = <T>(got: Checked<T>) => {
    if ("refuse" in got) out.push(`an import would refuse it: in ${got.refuse}`);
    else for (const f of got.flagged) out.push(describeFlagged(f));
  };
  for (const name of ["spl-history.json", "attendance-history.json", "service-timeline.json"] as const) {
    await new Promise((resolve) => setImmediate(resolve));
    const file = parse(name);
    if (file !== null) take(keyedRecords(name, file));
  }
  const baptisms = parse("baptism.json");
  if (baptisms !== null) take(baptismSessions(baptisms));
  return out;
}

/** Is this the config snapshot — plain JSON with the snapshot's kind? Read only the
 *  head: a year of config is megabytes and the marker is in the first object. */
function looksLikeConfigSnapshot(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 512));
  return head.includes('"stage-utility-config"');
}

/** An archive unpacked and checked: the records to write, and those of them
 *  flagged. See archive-check.ts. */
interface Bundle {
  files: UnpackedArchive;
  manifest: ArchiveManifest;
  spl: ServiceSplHistory[];
  attendance: ServiceAttendance[];
  timeline: ServiceTimeline[];
  sessions: BaptismSession[];
  flagged: Flagged[];
}

/**
 * Unpack `zip` to a scratch folder, hand it to `run`, and remove the folder
 * however `run` ends. inspect and import both read an archive through this.
 */
async function withBundle<T>(zip: Uint8Array, run: (bundle: Bundle) => Promise<T>): Promise<T> {
  let dir: string;
  try {
    dir = await makeScratch();
  } catch (err) {
    throw scratchFailed(err);
  }
  try {
    return await run(open(zip, dir));
  } finally {
    await dropScratch(dir);
  }
}

/**
 * Unpack into `dir` and check everything, so a caller reads only what passed.
 * Throws a readable reason, on an [archive] line, for what would corrupt a
 * store: nothing is written before this returns. inspect runs the same, so an
 * archive it accepts is one import takes.
 */
function open(zip: Uint8Array, dir: string): Bundle {
  let files: UnpackedArchive;
  try {
    files = unzipBounded(zip, dir);
  } catch (err) {
    // Refused, or this box's disk would not take it: neither is "not a zip".
    if (err instanceof ArchiveRefusedError || err instanceof ArchiveScratchError) throw err;
    // The realistic mistake is a config snapshot (plain JSON): name it here.
    throw refuseArchive(
      looksLikeConfigSnapshot(zip)
        ? "That is a config snapshot, not a Stage Utility data archive. Restore it under Config snapshots."
        : "That file is not a readable zip, or the sizes it lists are impossible (a packed size past the end of the file, or an entry that would unpack too far).",
    );
  }
  const raw = files.get("manifest.json");
  if (!raw) throw refuseArchive("That archive has no manifest — it was not produced by Stage Utility.");
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw refuseArchive("That archive's manifest is unreadable.");
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw refuseArchive("That archive's manifest is not an object — it was not produced by Stage Utility.");
  }
  const m = manifest as Record<string, unknown>;
  if (m.kind !== ARCHIVE_KIND) {
    throw refuseArchive(
      m.kind === "stage-utility-config"
        ? "That is a config snapshot, not a Stage Utility data archive. Restore it under Config snapshots."
        : "Unrecognized file — not a Stage Utility data archive.",
    );
  }
  if (typeof m.version === "number" && m.version > ARCHIVE_VERSION) {
    throw refuseArchive(`That archive is version ${m.version}; this build reads up to ${ARCHIVE_VERSION}. Update first.`);
  }
  const fault = manifestFault(m);
  if (fault) throw refused(fault);

  const flagged: Flagged[] = [];
  const take = <T>(got: Checked<T>): T[] => {
    if ("refuse" in got) throw refused(got.refuse);
    flagged.push(...got.flagged);
    return got.kept;
  };
  const keyed = <F extends KeyedStoreFile>(name: F): KeyedStoreRecord[F][] => {
    const file = requireStore(files, name);
    return file === null ? [] : take(keyedRecords(name, file));
  };
  return {
    files,
    manifest: m as unknown as ArchiveManifest,
    spl: keyed("spl-history.json"),
    attendance: keyed("attendance-history.json"),
    timeline: keyed("service-timeline.json"),
    sessions: take(baptismSessions(requireStore(files, "baptism.json") ?? {})),
    flagged,
  };
}

/**
 * The first raw CSV a merge could not combine with this box's copy, as a
 * refusal names it, or null. A merge interleaves rows by time and cannot do so
 * across two column sets (mergeCsv), so an archive holding one is refused
 * before anything is written rather than one side's rows being dropped. A file
 * this box does not have, or cannot read, is left to the write, which reports
 * it as not written; one whose rows are all here already (`holderOf`) is not merged.
 */
async function csvMergeFault(services: ArchiveServiceMeta[], files: UnpackedArchive, holderOf: HolderOf): Promise<string | null> {
  for (const s of services) {
    if (!s.dir) continue;
    const prefix = `archive/${s.dir}/`;
    for (const name of files.names()) {
      if (!name.startsWith(prefix) || !name.endsWith(".csv")) continue;
      const leaf = path.basename(name);
      const dest = path.join(archiveRoot(), serviceDirName(s.serviceKey, s.serviceDate), leaf);
      if (!isInside(archiveRoot(), dest)) continue;
      let existing: string;
      try {
        existing = await fs.readFile(dest, "utf8");
      } catch {
        continue;
      }
      // Read from the scratch folder, one entry at a time, as the write does.
      const theirs = new TextDecoder().decode((await files.read(name))!);
      if (existing && mergeCsv(existing, theirs, parseRows, encodeRow) === null && !(await holderOf(name, s).catch(() => null))) {
        return `${leaf} for ${s.serviceKey}: its columns are not the ones this machine recorded, so the two cannot be merged`;
      }
    }
  }
  return null;
}

/** A flagged record as a log line says it. */
function describeFlagged(f: Flagged): string {
  return `${f.key} in ${f.file} is written as it is, though ${f.reason}.`;
}

/** A record or manifest that would corrupt a store. */
function refused(fault: string): Error {
  return refuseArchive(`That archive was not imported: in ${fault}. Nothing was written.`);
}

/** Parse a store member, refusing rather than importing nothing from a corrupt
 *  one. Null when the archive does not carry it. */
function requireStore(files: UnpackedArchive, name: string): unknown {
  const raw = files.get(`stores/${name}`);
  if (!raw) return null;
  try {
    return JSON.parse(new TextDecoder().decode(raw));
  } catch {
    throw refuseArchive(`The archive's ${name} is unreadable — nothing was imported.`);
  }
}

/** Every record this box holds for a serviceKey, across the three keyed stores. */
async function localRecordsByKey(): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  const put = (store: string, r: { serviceKey: string }) => {
    const e = out.get(r.serviceKey) ?? {};
    e[store] = r;
    out.set(r.serviceKey, e);
  };
  for (const r of await splHistoryStore.listStrict()) put("spl", splHistoryStore.asStored(r));
  for (const r of await attendanceStore.listStrict()) put("attendance", r);
  for (const r of await serviceTimelineStore.listStrict()) put("timeline", serviceTimelineStore.asStored(r));
  return out;
}

/** The same, for the records inside an archive. */
function archiveRecordsByKey(bundle: Bundle): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const put = (store: string, r: { serviceKey: string; items?: unknown[] }) => {
    const e = out.get(r.serviceKey) ?? {};
    e[store] = r;
    out.set(r.serviceKey, e);
  };
  // A list a record lacks is an empty one here, as the store reads it.
  for (const r of bundle.spl) put("spl", { ...r, items: r.items ?? [] });
  for (const r of bundle.attendance) put("attendance", r);
  for (const r of bundle.timeline) put("timeline", { ...r, items: r.items ?? [] });
  return out;
}

/** What an import would do. Writes nothing. */
export async function inspectArchive(zip: Uint8Array): Promise<ImportPlan> {
  return withBundle(zip, (bundle) => inspectBundle(bundle));
}

async function inspectBundle(bundle: Bundle): Promise<ImportPlan> {
  const { manifest } = bundle;
  const local = await localServices();
  const services = manifest.services;

  // Compare content: the archive's copy may hold a longer recording of a service
  // already here, which is the one number worth acting on.
  const mine = await localRecordsByKey();
  const theirs = archiveRecordsByKey(bundle);
  const differs = (key: string) => canonicalJson(mine.get(key) ?? {}) !== canonicalJson(theirs.get(key) ?? {});

  const present = services.filter((s) => local.has(s.serviceKey));
  const localIds = new Set((await baptismStore.listSessions()).map((s) => s.id));
  const freshSessions = bundle.sessions.filter((s) => !localIds.has(s.id));
  const freshOf = (key: string) => freshSessions.filter((x) => x.serviceKey === key).length;
  // Every service the import would write something of, asked as the import
  // asks: its records, raw files or baptism sessions.
  const openServices: ImportPlan["openServices"] = [];
  const asked = new Set<string>();
  const merging = await partWayServices();
  const [merges, inArchive] = [await finishedMerges(), archiveHas(services, bundle.files)];
  const holderOf: HolderOf = (name, s) => rowsAlreadyIn(name, s, bundle.files, local, merges, inArchive);
  const concerned = [...services, ...sessionServices(freshSessions, services)];
  const elsewhere = await heldInAnother(concerned, bundle.files, local, merging);
  for (const s of concerned) {
    if (asked.has(s.serviceKey)) continue;
    asked.add(s.serviceKey);
    const sessions = freshOf(s.serviceKey);
    const entry = openEntry(s, sessions, merging);
    const held = elsewhere.get(s.serviceKey);
    if (!entry && held) {
      const target = services.find((x) => x.serviceKey === held.into.serviceKey);
      const setBack = target && differs(target.serviceKey) && !openEntry(target, 0, merging);
      openServices.push({ ...held, newBaptismSessions: sessions, inEveryMode: !setBack });
    }
    if (!entry) continue;
    const isNew = !local.has(s.serviceKey);
    const differing = !isNew && differs(s.serviceKey);
    const inEveryMode = entry.reason === "merging" || isNew || sessions > 0 || (!differing && (await lacksARawFile(bundle.files, s, holderOf)));
    if (inEveryMode || differing) openServices.push({ ...entry, inEveryMode });
  }
  // An open one is in openServices already, as left out.
  // A Set: a manifest may list a service twice, and the import fills it once.
  const missingFiles = new Set<string>();
  for (const s of present) {
    const open = openServices.some((o) => o.serviceKey === s.serviceKey);
    if (!differs(s.serviceKey) && !open && (await lacksARawFile(bundle.files, s, holderOf))) missingFiles.add(s.serviceKey);
  }
  const identicalMissingFiles = missingFiles.size;

  return {
    manifest,
    newServices: services.filter((s) => !local.has(s.serviceKey)),
    identicalServices: present.filter((s) => !differs(s.serviceKey)),
    differingServices: present.filter((s) => differs(s.serviceKey)),
    openServices,
    identicalMissingFiles,
    // Counting those of an open service: whether it is left out depends on the
    // mode, so the panel takes each one's newBaptismSessions off.
    newBaptismSessions: freshSessions.length,
  };
}

/**
 * Merge an archive into this install.
 *
 * Read and validate everything first, then write: every parse and check happens
 * in `open`, above the first upsert, so a corrupt member cannot leave half a year
 * imported.
 */
/** A timeline record as the import checks its corrections: unvalidated, so
 *  every field is read with care. */
interface ImportedItem {
  itemId: string;
  title?: unknown;
  sequence?: number;
  startedAt?: unknown;
  endedAt?: unknown;
}
interface ImportedEdit {
  itemId: string;
  sequence: number;
  startedAt?: unknown;
  endedAt?: unknown;
}
interface ImportedTimeline {
  serviceKey: string;
  serviceDate: string;
  startedAt?: unknown;
  endedAt?: unknown;
  items?: ImportedItem[];
  itemTimeEdits?: ImportedEdit[];
}

export async function importArchive(
  zip: Uint8Array,
  opts: { mode?: ServiceDisposition } = {},
): Promise<ImportResult> {
  // In turn with the History changes: a merge running beside it deleted what it wrote.
  return asArchiveImport(() => withBundle(zip, (bundle) => inTurn("an archive import", () => importBundle(bundle, opts.mode ?? "skip"))));
}

/** What an import stopped at its deadline (holdLimits) says of each raw file it did not write. */
export const IMPORT_STOPPED =
  "Not imported: the disk was too slow to answer, so the import stopped before this file. " +
  "Nothing recorded was lost; import the archive again to bring this file in.";

/** What the [archive] line says of a service left out, and when to import again; times in the app's zone. */
function leftOutBecause(s: LeftOutService): string {
  switch (s.reason) {
    case "merging":
      return "it is in a merge that has not finished; finish it in History, then import again.";
    case "recording":
      return "it is recording right now, so none of it was imported; import the archive again after it ends.";
    case "baptism":
      return "a baptism session for it is in progress, so none of it was imported; import the archive again after the session is finished.";
    case "taper":
      return (
        `it ended at ${clockOf(Date.parse(s.endedAt))} and is still counting attendance until ${clockOf(Date.parse(s.countingUntil))}, ` +
        "so none of it was imported; import the archive again after that."
      );
    case "merged": {
      const merged = `it was merged into ${s.into.serviceKey} on this machine.`;
      if (s.notHere === null) return `${merged} Whether the archive holds readings of it that are not here is not known.`;
      return s.notHere > 0 ? `${merged} The archive holds ${s.notHere} reading(s) of it that are not here.` : merged;
    }
  }
}

/** Where a bundle's raw entry lands, or null for a name that must not be written (said unless `quiet`). */
function rawDestination(name: string, dirName: string, quiet = false): string | null {
  // A zip's own directory entry (`archive/<dir>/`) is structure, not a file.
  if (name.endsWith("/")) return null;
  // Reject '', '.', '..' and NUL leaves: '..' joins to the archive root (EISDIR
  // after records were written), '.' writes a file where the service dir belongs.
  const leaf = path.basename(name);
  if (leaf === "" || leaf === "." || leaf === ".." || leaf.includes("\0")) {
    if (!quiet) console.warn(`[archive] skipped a bundle entry with an unusable name: ${scrub(JSON.stringify(name))}`);
    return null;
  }
  // A write that was in flight when the archive was taken (an export from before
  // it skipped these): never a file of the service.
  if (isWriteTempName(leaf)) {
    if (!quiet) console.warn(`[archive] skipped a bundle entry that is an unfinished write: ${scrub(JSON.stringify(name))}`);
    return null;
  }
  const dest = path.join(archiveRoot(), dirName, leaf);
  // Strictly under the root, never the root itself.
  if (!isInside(archiveRoot(), dest) || path.resolve(dest) === path.resolve(archiveRoot())) return null;
  return dest;
}

/** Write one raw entry: merged into the file here (a union counting copies), or over it. */
async function importRawFile(files: Bundle["files"], name: string, dest: string, merging: boolean): Promise<void> {
  // Read here, one entry at a time: only this one is in memory.
  const bytes = (await files.read(name))!;
  await fs.mkdir(path.dirname(dest), { recursive: true });
  let out = new TextDecoder().decode(bytes);
  if (merging && name.endsWith(".csv")) {
    let existing = "";
    try {
      existing = await fs.readFile(dest, "utf8");
    } catch (err) {
      // Nothing here yet: take theirs whole. A file that is there and
      // cannot be read fails this member rather than being replaced.
      if (!isNotFound(err)) throw err;
    }
    // csvMergeFault refused the archive for a column set that disagrees;
    // a file changed since is this member's failure, not a ragged file.
    if (existing) {
      const merged = mergeCsv(existing, out, parseRows, encodeRow);
      if (merged === null) throw new Error("its columns no longer match the file here");
      out = merged;
    }
  }
  // atomicWrite: a torn merge would truncate this box's own rows. The
  // appender reopens by path, so a rename cannot strand a live recording.
  await atomicWrite(dest, name.endsWith(".csv") ? out : bytes);
}

async function importBundle(bundle: Bundle, mode: ServiceDisposition): Promise<ImportResult> {
  const { files, manifest, spl, attendance, timeline } = bundle;
  const local = await localServices();

  // `mode` is the choice for the whole import. The UI sends only the mode: a list
  // of every key would pass the HTTP header limit.
  //
  // Mode applies only to services whose content DIFFERS, so the result matches
  // the readout the operator agreed to ("50 differ" must not come back as
  // "merged 56").
  const mineByKey = await localRecordsByKey();
  const theirsByKey = archiveRecordsByKey(bundle);
  const contentDiffers = (key: string) =>
    canonicalJson(mineByKey.get(key) ?? {}) !== canonicalJson(theirsByKey.get(key) ?? {});
  const dispositionOf = (key: string): ServiceDisposition => (contentDiffers(key) ? mode : "skip");
  const replace = { has: (k: string) => dispositionOf(k) === "replace" };
  const merge = { has: (k: string) => dispositionOf(k) === "merge" };

  const services = manifest.services;
  const isNew = (k: string) => !local.has(k);
  const wanted = services.filter((s) => isNew(s.serviceKey) || replace.has(s.serviceKey) || merge.has(s.serviceKey));

  const localBaptismIds = new Set((await baptismStore.listSessions()).map((s) => s.id));
  const freshSessions = bundle.sessions.filter((s) => !localBaptismIds.has(s.id));

  // A recording in progress is not written over, in any mode: its recorder
  // saves its own copy over the record, and a replaced raw file loses every row
  // recorded since the archive was taken. Such a service is left out whole,
  // and said: its records, its raw files and its baptism sessions. Checked
  // now, so it neither refuses the rest of the archive nor is counted, and
  // again as each service's turn comes (admit, below), and before the sessions.
  const leftOut = new Map<string, LeftOutService>();
  // None can begin or end while this import has its turn.
  const merging = await partWayServices();
  const freshOf = (key: string) => freshSessions.filter((x) => x.serviceKey === key).length;
  const leaveOut = (entry: LeftOutService) => {
    leftOut.set(entry.serviceKey, entry);
    console.warn(`[archive] import: left out ${scrub(entry.serviceKey)} (${scrub(entry.serviceDate)}): ${scrub(leftOutBecause(entry))}`);
  };
  const leaveOutIfOpen = (s: ArchiveServiceMeta): boolean => {
    if (leftOut.has(s.serviceKey)) return true;
    const entry = openEntry(s, freshOf(s.serviceKey), merging);
    if (entry) leaveOut(entry);
    return entry !== null;
  };
  // A service the import writes only the baptism sessions of (one that is
  // identical, or differs under Keep mine) is asked too, whatever the mode.
  const withSessions = sessionServices(freshSessions, services);
  const elsewhere = await heldInAnother([...services, ...withSessions], files, local, merging);
  // Left out and said in every mode, whether or not this import would have written it.
  for (const s of services) if (merging.has(s.serviceKey)) leaveOutIfOpen(s);
  wanted.forEach(leaveOutIfOpen);
  // A recording merged away here comes back only with a Replace that sets its target back to the archive's.
  for (const s of [...services, ...withSessions]) {
    const held = elsewhere.get(s.serviceKey);
    if (!held || leftOut.has(s.serviceKey)) continue;
    const target = services.find((x) => x.serviceKey === held.into.serviceKey);
    if (!target || !replace.has(target.serviceKey) || leftOut.has(target.serviceKey)) leaveOut({ ...held, newBaptismSessions: freshOf(s.serviceKey) });
  }
  const touched = wanted.filter((s) => !leftOut.has(s.serviceKey));
  const wantedKeys = new Set(wanted.map((s) => s.serviceKey));
  for (const s of withSessions) if (!wantedKeys.has(s.serviceKey)) leaveOutIfOpen(s);
  // A recorder's retry would write its held copy back over what lands here.
  assertSaved("imported over", ...new Set(touched.map((s) => s.serviceKey)));

  // Sessions are added last: a refusal there would come after everything else
  // was written.
  const baptismRefused = freshSessions.length > 0 ? baptismStore.refusingSaves() : null;
  if (baptismRefused) throw baptismRefused;
  // s.dir is the manifest's claim: used only to match entry names; the
  // destination is recomputed by serviceDirName, so a crafted manifest cannot
  // walk out of the archive root.
  const namesOf = (s: ArchiveServiceMeta) => [...files.names()].filter((name) => name.startsWith(`archive/${s.dir}/`));
  const inArchive = archiveHas(services, files);
  const merges = await finishedMerges();
  const mergedIn = new MergedInFiles(services, merges, inArchive);
  const holderOf: HolderOf = (name, s) =>
    rowsAlreadyIn(name, s, files, local, merges, inArchive, (key, file) => replace.has(key) && !leftOut.has(key) && inArchive(key, file));
  const csvFault = await csvMergeFault(touched.filter((t) => merge.has(t.serviceKey)), files, holderOf);
  if (csvFault) throw refused(csvFault);

  for (const f of bundle.flagged) console.warn(`[archive] import: ${scrub(describeFlagged(f), 600)}`);
  const samplesLeftOut: { serviceKey: string; count: number }[] = [];

  // ── Write phase: everything below is known-good. ──
  // One service at a time, its raw files and then its records.
  //
  // The last moment a service can be left out is right before its first
  // write: its hold, or with no raw files its first record. From then on it is
  // written whole; a recording that opens after the hold is taken waits in it
  // (sampleArchive.withHold), and the hold is taken in the same tick as this
  // check. Raw files go first for that reason: a recording that opens between
  // the hold's release and the records lands its rows regardless, where one
  // that opened between the records and a later hold lost its rows to the
  // replace. What such a recorder saves over the record is still rebuilt from
  // those rows (Rebuild from raw).
  const started = new Set<string>();
  const admit = (s: ArchiveServiceMeta): boolean => {
    if (started.has(s.serviceKey)) return true;
    if (leaveOutIfOpen(s)) return false;
    started.add(s.serviceKey);
    return true;
  };

  // A merged service fills its gaps from the archive; a new or replaced one takes
  // the archive's record wholesale. See merge-records.ts for what "fill" means.
  const writeRecord = async <T extends { serviceKey: string }>(
    s: ArchiveServiceMeta,
    theirs: T | undefined,
    get: (k: string) => Promise<T | null>,
    upsert: (r: T) => Promise<void>,
    mergeOne: (mine: T, theirs: T) => T,
    /** The last step before the write, on the record as it will be stored, whatever the mode. */
    finish: (rec: T, mine: T | null) => T = (rec) => rec,
  ) => {
    if (!theirs) return;
    const mine = merge.has(s.serviceKey) ? await get(s.serviceKey) : null;
    if (!admit(s)) return;
    await upsert(finish(mine ? mergeOne(mine, theirs) : theirs, mine));
  };
  const splOf = new Map(spl.map((r) => [r.serviceKey, splHistoryStore.asRead(r)]));
  const attendanceOf = new Map(attendance.map((r) => [r.serviceKey, r]));
  const timelineOf = new Map(timeline.map((r) => [r.serviceKey, serviceTimelineStore.asRead(r)]));
  // Said once the record is saved: a save that fails changed nothing.
  const convertedToRaw = new Set<string>();
  // A correction whose run loses the merge clash is reported per service, not
  // swallowed: it is the operator's work.
  const itemTimeEditsDropped: { serviceKey: string; runs: string[]; corrections: RemovedCorrection[] }[] = [];
  // This machine's own corrections an imported record no longer takes, apart from the archive's.
  const ownItemTimeEditsDropped: { serviceKey: string; runs: string[]; corrections: RemovedCorrection[] }[] = [];
  // This machine's corrections of each service it merged, as they were, to tell
  // its own from the archive's when the check after the close removes one.
  const ownEditsOf = new Map<string, readonly ImportedEdit[]>();
  /** Name what the import left out, item and times, in the report and on a line. */
  const reportDropped = (
    rec: ImportedTimeline,
    archive: readonly ImportedEdit[],
    own: readonly ImportedEdit[],
    items: readonly ImportedItem[],
    /** True where two records were merged: the merge's reasons are the true ones there. */
    merged: boolean,
  ) => {
    const add = (list: typeof itemTimeEditsDropped, edits: readonly ImportedEdit[]) => {
      const corrections = removedCorrections(edits, items);
      const entry = list.find((d) => d.serviceKey === rec.serviceKey);
      if (entry) {
        entry.runs.push(...corrections.map((c) => c.run));
        entry.corrections.push(...corrections);
      } else list.push({ serviceKey: rec.serviceKey, runs: corrections.map((c) => c.run), corrections });
      return corrections;
    };
    if (archive.length) {
      const corrections = add(itemTimeEditsDropped, archive);
      console.warn(
        `[archive] import into ${scrub(rec.serviceKey)}: ` +
          `${scrub(archive.length)} item time correction(s) were not applied ` +
          `(${scrub(describeRemoved(corrections, rec.serviceDate), REMOVED_LINE_MAX)}): ` +
          (merged ? `${scrub(NOT_APPLIED_BECAUSE)} this machine has its own correction for it.` : "the correction does not fit the record as it was imported."),
      );
    }
    if (own.length) {
      const corrections = add(ownItemTimeEditsDropped, own);
      console.warn(
        `[archive] import into ${scrub(rec.serviceKey)}: ${scrub(own.length)} of this machine's own item time correction(s) ` +
          `no longer fit the imported record and were removed (${scrub(describeRemoved(corrections, rec.serviceDate), REMOVED_LINE_MAX)}); ` +
          "re-enter them in Edit times if they still apply.",
      );
    }
  };
  /** Of the corrections a check removed, which were this machine's own (by item and times). */
  const ownOf = (key: string, removed: readonly ImportedEdit[]) => {
    const own = ownEditsOf.get(key) ?? [];
    const mine = removed.filter((e) => own.some((o) => o.itemId === e.itemId && sameCorrection(o, e)));
    return { own: mine, archive: removed.filter((e) => !mine.includes(e)) };
  };
  /**
   * Every timeline record the import writes, whatever the mode, passes through
   * here as the last step: a correction the edit route would refuse on it is
   * left out and named. A merged record was checked as it merged; a new or a
   * replaced one is the archive's as it came.
   */
  const finishTimeline = <T extends ImportedTimeline>(rec: T, mine: T | null): T => {
    if (mine) ownEditsOf.set(rec.serviceKey, mine.itemTimeEdits ?? []);
    const { taken, refused } = correctionsTheRecordTakes(rec, rec.itemTimeEdits ?? []);
    if (refused.length === 0) return rec;
    const out = { ...rec };
    if (taken.length) out.itemTimeEdits = taken;
    else delete out.itemTimeEdits;
    const { own, archive } = ownOf(rec.serviceKey, refused);
    reportDropped(rec, archive, own, rec.items ?? [], mine != null);
    return out;
  };
  const recordsWritten = new Set<string>();
  const writeRecords = async (s: ArchiveServiceMeta) => {
    if (recordsWritten.has(s.serviceKey)) return; // a key the manifest lists twice
    recordsWritten.add(s.serviceKey);
    await writeRecord(
      s,
      splOf.get(s.serviceKey),
      (k) => splHistoryStore.get(k),
      (r) => splHistoryStore.upsert(r),
      (a, b) => {
        const { record, withoutPrimaryReading } = mergeSplRecord(a as never, b as never);
        if (withoutPrimaryReading > 0) {
          console.warn(
            `[archive] import into ${scrub(a.serviceKey)}: ${scrub(withoutPrimaryReading)} item(s) ` +
              `from the archive never read ${scrub(record.metricKey)}, this record's primary metric; their own readings are kept by name.`,
          );
        }
        return record as never;
      },
    );
    await writeRecord(
      s,
      attendanceOf.get(s.serviceKey),
      (k) => attendanceStore.get(k),
      async (r) => {
        await attendanceStore.upsert(r);
        if (convertedToRaw.has(r.serviceKey)) {
          console.log(
            `[archive] import into ${scrub(r.serviceKey)}: attendance converted to raw counts to join a recording with no start count; ` +
              "its figures now read as the day's running total.",
          );
        }
      },
      (a, b) => {
        const { record, frames, implausible, skippedSamples, convertedToRaw: toRaw } = mergeAttendanceRecord(a as never, b as never);
        const key = a.serviceKey;
        if (toRaw) convertedToRaw.add(key);
        // Either way the series were joined unshifted, so the curve may step where
        // they meet. "implausible": a baseline is wrong.
        if (frames === "implausible") {
          console.warn(
            `[archive] import into ${scrub(key)}: merged the attendance without aligning it, because ` +
              `${scrub(implausible ?? "the two baselines cannot both be right")}.`,
          );
        }
        // "unknown": a baseline that is not a number.
        if (frames === "unknown") {
          console.warn(
            `[archive] import into ${scrub(key)}: one side's attendance baseline is not a number, ` +
              "so the two recordings were merged without aligning them.",
          );
        }
        if (skippedSamples > 0) {
          samplesLeftOut.push({ serviceKey: key, count: skippedSamples });
          console.warn(`[archive] import into ${scrub(key)}: left out ${scrub(skippedSamples)} attendance sample(s) that were not readings.`);
        }
        return record as never;
      },
    );
    await writeRecord(
      s,
      timelineOf.get(s.serviceKey),
      (k) => serviceTimelineStore.get(k),
      (r) => serviceTimelineStore.upsert(r),
      (a, b) => {
        const { record, droppedItemTimeEdits, ownItemTimeEditsDropped: ownDropped } = mergeTimelineRecord(a as never, b as never);
        // With the item and the times, so each can be entered again.
        reportDropped(a as ImportedTimeline, droppedItemTimeEdits, ownDropped, [...(a.items ?? []), ...(b.items ?? [])], true);
        return record as never;
      },
      finishTimeline,
    );
  };

  // Raw files. A null dir means the service predates the archive and has none.
  // Merging unions whole rows, counting copies; replacing overwrites the file
  // outright. A service whose record is already the archive's takes only the
  // files missing here and leaves every file it has alone: a raw write that
  // failed still wrote its service's records, so this is what brings that file
  // in on a retry when it is missing. A service left out because it is
  // recording fills nothing: admit refuses it.
  const rawFilesFailed: ImportResult["rawFilesFailed"] = [];
  const readersNotTold: string[] = [];
  const leftoversSetAside: LeftoverSetAside[] = [];
  const touchedKeys = new Set(touched.map((s) => s.serviceKey));
  const fillsOnly = (key: string) => !wantedKeys.has(key) && !contentDiffers(key);
  /** Whether this import writes `dest`: the same test for the write and for what a stop left out. */
  const writes = async (key: string, dest: string) => touchedKeys.has(key) || (fillsOnly(key) && !(await fileExists(dest)));
  // Each service's folder is held while its files are written: a row the
  // recorder appended between the read of a file below and its write was
  // written over. One at a time, so a folder is held for its own files only.
  // Entries taken in hand, so a stop can say which were not.
  const attempted = new Set<string>();
  /** The raw files of `s` this import writes and has not taken in hand. */
  const notTaken = async (s: ArchiveServiceMeta): Promise<string[]> => {
    const out: string[] = [];
    for (const name of namesOf(s)) {
      if (attempted.has(name)) continue;
      const dest = rawDestination(name, serviceDirName(s.serviceKey, s.serviceDate));
      if (dest && (await writes(s.serviceKey, dest))) out.push(dest);
    }
    return out;
  };
  let stopped: HoldStoppedError | null = null;
  /** Identical services whose missing raw files were brought in. */
  const filledKeys: string[] = [];
  // Services the stop left with raw files to write: their records wait too.
  const stoppedKeys = new Set<string>();
  /** Whether this import sets its records to the archive's, in a turn of its own. */
  const setsRecords = (key: string) => touchedKeys.has(key) && (isNew(key) || replace.has(key));
  const lacksRaw = (s: ArchiveServiceMeta) => rawFilesFailed.some((f) => path.dirname(f.file) === serviceDirName(s.serviceKey, s.serviceDate));
  // One merged away here goes before each it went into: the other way round, a stop between them left it out for good.
  for (const s of [...services].sort((x, y) => mergedIn.steps(y.serviceKey) - mergedIn.steps(x.serviceKey))) {
    const isTouched = touchedKeys.has(s.serviceKey);
    if (!isTouched && !(s.dir && fillsOnly(s.serviceKey))) continue;
    if (s.dir && !stopped) {
      const names = namesOf(s);
      const dirName = serviceDirName(s.serviceKey, s.serviceDate);
      // Held only when something is missing: a normal import of a service already here holds nothing.
      const missing = isTouched || (await lacksARawFile(files, s, holderOf));
      // No await between the open check and withHold, which takes the hold before its first.
      if (missing && admit(s)) {
        let filled = 0;
        try {
          await sampleArchive.withHold(
            [dirName],
            async () => {
              for (const name of names) {
                const dest = rawDestination(name, dirName);
                if (!dest) {
                  attempted.add(name);
                  continue;
                }
                // Asked again under the hold: nothing can write the folder now.
                if (!(await writes(s.serviceKey, dest))) continue;
                // Under the hold: a write that fails leaves this file as it was (atomicWrite).
                const keptHere = await fileExists(dest);
                try {
                  // Merged into the file of its name, rows this machine has under another would be here twice.
                  const holder = keptHere && !merge.has(s.serviceKey) ? null : await holderOf(name, s);
                  if (holder !== null) {
                    attempted.add(name);
                    if (!keptHere || holder !== s.serviceKey) console.log(`[archive] import: did not write ${scrub(path.relative(archiveRoot(), dest))}: every row of it is in ${scrub(holder)} here already.`);
                    continue;
                  }
                  if (keptHere && isNew(s.serviceKey) && !merge.has(s.serviceKey)) await setLeftoverAside(name, s, files, leftoversSetAside);
                  // Not before: stopped while it was compared, this file is not in hand, and the service waits for the retry.
                  attempted.add(name);
                  // From the read of the file here to its rename, a row let in would be written over.
                  sampleArchive.beginWrite(dest);
                  await importRawFile(files, name, dest, merge.has(s.serviceKey));
                  if (!isTouched) filled++;
                } catch (err) {
                  if (err instanceof HoldStoppedError) throw err;
                  attempted.add(name);
                  // Raw-file failures are returned, not thrown: the import goes on to the records.
                  const reason = replyText(errorMessage(err));
                  // `dest` carries a bundle-supplied name: scrubbed, and kept out of the
                  // format string (a `%s` would consume the reason).
                  console.error(`[archive] could not write from the bundle: ${scrub(dest)} (${scrubCause(scrubError(err))})`);
                  rawFilesFailed.push({ file: path.relative(archiveRoot(), dest), reason, ...(keptHere && (await fileExists(dest)) ? { keptHere: true as const } : {}) });
                } finally {
                  sampleArchive.endWrite();
                }
              }
            },
            { stoppedMessage: IMPORT_STOPPED, startBy: Date.now() + holdLimits.importServiceMs, notTold: readersNotTold },
          );
        } catch (err) {
          if (!(err instanceof HoldStoppedError)) throw err;
          stopped = err;
        } finally {
          if (filled > 0) {
            filledKeys.push(s.serviceKey);
            console.log(
              `[archive] import: brought in ${scrub(filled)} raw file(s) of ${scrub(s.serviceKey)} that were missing here; ` +
                "its record was already the archive's, and the files it had were left as they are.",
            );
          }
        }
      } else if (missing) {
        continue; // left out: recording
      }
    }
    if (stopped && s.dir && !leftOut.has(s.serviceKey)) {
      // The stop leaves a service's records unwritten while any raw file it
      // would write is not: written, they would match the archive's, and the
      // retry would then take only the files missing here, leaving a file this
      // machine already had unreplaced or unmerged. Unwritten, the retry finds
      // the service still differing and redoes it whole in the same mode. Each
      // such file is said. A write that FAILED is not this: its records land
      // (above), so History shows the service and the panel says its samples
      // are missing.
      const left = await notTaken(s);
      if (left.length > 0) {
        // Not reached: a service that is recording now is left out, as it would have been.
        if (!started.has(s.serviceKey) && leaveOutIfOpen(s)) continue;
        for (const dest of left) {
          rawFilesFailed.push({ file: path.relative(archiveRoot(), dest), reason: stopped.message, stopped: true });
        }
        if (isTouched) stoppedKeys.add(s.serviceKey);
        continue;
      }
    }
    if (!isTouched) continue;
    if (setsRecords(s.serviceKey)) {
      if (!admit(s)) continue;
      // Its records last. Written while a service merged into it is not back whole, or a file
      // of that one is still in it, they would be the archive's, and the retry would pass it by.
      // So do those of a new one whose files are in a service with no turn of its own: they are settled in this one.
      const leftIn = isNew(s.serviceKey) ? mergedIn.leftIn(s.serviceKey, local).filter((t) => !setsRecords(t.serviceKey)) : [];
      const waits = [...mergedIn.sourcesOf(s.serviceKey), ...(leftIn.length > 0 ? [s] : [])].find((x) => {
        const out = leftOut.get(x.serviceKey);
        return stoppedKeys.has(x.serviceKey) || (out && out.reason !== "merged") || lacksRaw(x);
      });
      try {
        if (waits) throw new Error(`${waits.serviceKey}, whose files a merge had moved, is not back whole`);
        for (const t of leftIn) {
          if (openEntry(t, 0, merging)) throw new Error(`${t.serviceKey}, which holds files of it, is recording or in a merge`);
          await mergedIn.settle(t, s);
        }
        await mergedIn.settle(s);
        await markRecordsSet(s.serviceKey, manifest.createdAt);
      } catch (err) {
        console.error(`[archive] import: ${scrub(s.serviceKey)} is not finished, so its records are as they were; import the archive again: ${scrubCause(scrubError(err))}`);
        if (err instanceof HoldStoppedError) stopped = err;
        stoppedKeys.add(s.serviceKey);
        continue;
      }
    }
    await writeRecords(s);
  }
  // A service whose recording opened since the plan, and that this import has
  // not begun writing, is left out now, sessions and all; one it began
  // writing is written whole. No await from here to addSessions' first.
  for (const s of withSessions) if (!started.has(s.serviceKey) && !stoppedKeys.has(s.serviceKey)) leaveOutIfOpen(s);
  const importedKeys = new Set(touched.map((s) => s.serviceKey).filter((k) => !leftOut.has(k) && !stoppedKeys.has(k)));
  const listed = (keep: (k: string) => boolean) =>
    services.filter((s) => keep(s.serviceKey) && !leftOut.has(s.serviceKey) && !stoppedKeys.has(s.serviceKey)).map((s) => s.serviceKey);
  const added = listed(isNew);
  const replaced = listed((k) => !isNew(k) && replace.has(k));
  const merged = listed((k) => !isNew(k) && merge.has(k));
  const skipped = listed((k) => !isNew(k) && !replace.has(k) && !merge.has(k));
  // Sessions dedupe on id, not serviceKey (one service can hold several). Call
  // addSessions once: addSession re-applies the cap per call.
  // A left-out service's sessions are left out with it, and a stopped one's
  // come with the retry that writes its records.
  const sessionsToAdd = freshSessions.filter((x) => !leftOut.has(x.serviceKey ?? "") && !stoppedKeys.has(x.serviceKey ?? ""));
  // What the write added, not what was asked: a session recorded here since the plan is not added again.
  let sessionsAdded: BaptismSession[] = [];
  const baptismSessionsAdded = await baptismStore.addSessions(sessionsToAdd, (added) => (sessionsAdded = added));
  // One line per import: the services left out are each named above, with why.
  const sessionsLeftOut = [...leftOut.values()].reduce((n, o) => n + o.newBaptismSessions, 0);
  if (baptismSessionsAdded > 0) {
    const keyed = sessionsAdded.filter((x) => x.serviceKey);
    const services = `of ${scrub(new Set(keyed.map((x) => x.serviceKey)).size)} service(s)`;
    const keyless = sessionsAdded.length - keyed.length;
    // A session with no service key is not called a service.
    const what =
      keyless === 0
        ? ` ${services}`
        : `: ${[keyed.length > 0 && `${scrub(keyed.length)} ${services}`, `${scrub(keyless)} with no service`].filter(Boolean).join(", ")}`;
    console.log(
      `[archive] import: added ${scrub(baptismSessionsAdded)} baptism session(s)${scrub(what)}` +
        (sessionsLeftOut > 0 ? `; left out ${scrub(sessionsLeftOut)} of services left out (each named above).` : "."),
    );
  }

  // The boot repair ran before these records were here. Its failure is
  // returned, not thrown: the import itself has landed.
  let gapsRepaired: string[] = [];
  let gapRepairFailed: string | null = null;
  try {
    const repair = await repairArrivedRecords(importedKeys);
    gapsRepaired = repair.repaired;
    if (repair.waiting) gapRepairFailed = repair.waiting;
    else if (repair.failed.length) gapRepairFailed = `could not save ${repair.failed.length} repaired record(s)`;
  } catch (err) {
    gapRepairFailed = scrubCause(errorMessage(err));
    console.warn(`[archive] import: could not repair the boot-close gaps of the imported records: ${scrubCause(gapRepairFailed)}`);
  }

  // A record exported while open would read as live in History until the next
  // start closed it. After the repair, as at boot: the repair reads a record
  // this close leaves with no length as a gap it cannot measure.
  const openRecordsClosed = new Set<string>();
  let openCloseFailed: string | null = null;
  try {
    const { closed, failed } = await closeOpenRecords({ only: importedKeys, held: heldByRecorder });
    for (const c of closed) {
      openRecordsClosed.add(c.serviceKey);
      console.log(
        `[history] import: closed the open ${scrub(c.store)} record of ${scrub(c.serviceKey)} at ${scrub(c.endedAt)}, ` +
          (c.measured ? "the last in-service people count" : "the latest stamp it holds"),
      );
    }
    for (const f of failed) {
      console.warn(`[history] import: could not close the open ${scrub(f.store)} record of ${scrub(f.serviceKey)}, so the next start closes it: ${scrubCause(f.reason)}`);
    }
    if (failed.length > 0) openCloseFailed = `could not save ${failed.length} closed record(s): ${failed[0]!.reason}`;
  } catch (err) {
    // A store that could not be listed: nothing was closed.
    openCloseFailed = errorMessage(err);
    console.warn(`[history] import: could not close the open records it brought in, so the next start closes them: ${scrubCause(openCloseFailed)}`);
  }

  // The repair and the close above can move a record's end, and its items':
  // the record's window is final only now, so every timeline record the import
  // wrote is checked again against it, and what it no longer takes is left out
  // and named as at the write.
  let itemTimeEditsCheckFailed: string | null = null;
  for (const key of importedKeys) {
    if (heldByRecorder(key)) continue; // a recorder here is writing it, as the close leaves it
    try {
      const rec = await serviceTimelineStore.get(key);
      if (!rec?.itemTimeEdits?.length) continue;
      const { taken, refused } = correctionsTheRecordTakes(rec, rec.itemTimeEdits);
      if (refused.length === 0) continue;
      if (taken.length) rec.itemTimeEdits = taken;
      else delete rec.itemTimeEdits;
      await serviceTimelineStore.upsert(rec);
      const { own, archive } = ownOf(key, refused);
      reportDropped(rec as unknown as ImportedTimeline, archive, own, rec.items, false);
    } catch (err) {
      itemTimeEditsCheckFailed = errorMessage(err);
      console.warn(`[archive] import into ${scrub(key)}: could not check its item time corrections against its closed window: ${scrubCause(itemTimeEditsCheckFailed)}`);
    }
  }

  // As they now stand, not as the archive held them: a merge or a replace can
  // meet a timeline or attendance record already here, which History lists.
  const withTimeline = new Set((await serviceTimelineStore.list()).map((r) => r.serviceKey));
  const withAttendance = new Set((await attendanceStore.list()).map((r) => r.serviceKey));
  const splOnlyServices = (await splHistoryStore.list())
    .map((r) => r.serviceKey)
    .filter((k) => importedKeys.has(k) && !withTimeline.has(k) && !withAttendance.has(k));
  if (splOnlyServices.length > 0) {
    console.log(
      `[archive] import: ${scrub(splOnlyServices.length)} service(s) hold sound-level readings only, ` +
        "with no timeline or attendance record, so History does not list them.",
    );
  }

  return {
    added,
    skipped,
    merged,
    replaced,
    leftOut: [...leftOut.values()],
    baptismSessionsAdded,
    rawFilesFailed,
    mergedFilesSetAside: mergedIn.setAside,
    mergedFilesLeft: mergedIn.left,
    leftoversSetAside,
    readersNotTold,
    stoppedServices: [...stoppedKeys],
    recordsFlagged: bundle.flagged,
    samplesLeftOut,
    itemTimeEditsDropped,
    ownItemTimeEditsDropped,
    itemTimeEditsCheckFailed,
    gapsRepaired,
    // Read by the browser (archive-routes.ts), so no path of the server's; the log above keeps it.
    gapRepairFailed: gapRepairFailed && replyText(gapRepairFailed),
    openRecordsClosed: [...openRecordsClosed],
    openCloseFailed: openCloseFailed && replyText(openCloseFailed),
    splOnlyServices,
    filled: filledKeys,
  };
}

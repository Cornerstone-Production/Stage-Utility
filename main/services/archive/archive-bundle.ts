// archive-bundle.ts — the data archive: export, inspect, import.
//
// Separate from the config snapshot on purpose. History is excluded from that
// bundle because restoring it onto another install would fabricate services the
// machine never ran — true when cloning onto someone else's box, not true when
// rebuilding your own, which is what this exists for. Two bundles, two file names,
// two importers, so neither can be mistaken for the other; handing one to the
// other is refused by name.
//
// Import merges and never overwrites: a serviceKey already here is skipped and
// reported. See `importArchive` for the ordering that keeps a corrupt file from
// leaving half a year behind.

import { errorMessage, isNotFound } from "../errors.js";
import { replyText } from "../reply-error.js";
import { canonicalJson } from "../canonical-json.js";
import { scrub, scrubCause, scrubError } from "../scrub.js";
import { readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { APP_ROOT } from "../app-root.js";

import { strToU8, zipSync } from "fflate";

import { getUserDataPath } from "../app-paths.js";
import { attendanceStore } from "../attendance-store.js";
import { baptismStore } from "../baptism-store.js";
import { serviceTimelineStore } from "../service-timeline-store.js";
import { splHistoryStore } from "../spl-history-store.js";
import type { BaptismSession, ServiceAttendance, ServiceSplHistory, ServiceTimeline } from "../../types/stage.js";
import { StoreReadError } from "../data-store.js";
import { archiveRoot, isInside, serviceDirName } from "./archive-paths.js";
import { unreadableArchiveFile } from "./archive-rows.js";
import { ARCHIVE_UNZIP_LIMITS, ArchiveRefusedError, refuseArchive, unzipBounded } from "./archive-unzip.js";
import {
  baptismSessions,
  keyedRecords,
  manifestFault,
  type Checked,
  type KeyedStoreFile,
  type KeyedStoreRecord,
  type Flagged,
} from "./archive-check.js";
import { atomicWrite } from "../write-queue.js";
import { assertSaved } from "../history-edit.js";
import { repairArrivedRecords } from "../reconcile-records.js";
import { encodeRow, parseRows } from "../csv.js";
import {
  mergeAttendanceRecord,
  mergeCsv,
  mergeSplRecord,
  mergeTimelineRecord,
} from "./merge-records.js";

// main/services/archive/archive-bundle.ts → repo root is three levels up.
const REPO_ROOT = APP_ROOT;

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
  newBaptismSessions: number;
}

/** What to do with a service this box already has.
 *  - skip    keep what is here, ignore the archive's copy (the default)
 *  - merge   fill the gaps: take what is missing, never overwrite what is here
 *  - replace discard the local copy entirely in favour of the archive's */
export type ServiceDisposition = "skip" | "merge" | "replace";

export interface ImportResult {
  added: string[];
  skipped: string[];
  merged: string[];
  replaced: string[];
  baptismSessionsAdded: number;
  /**
   * Raw archive files this import could not write, with the reason.
   *
   * A per-file failure must not abort an import whose summary records are
   * already applied — but it must not be invisible either. On a full card every
   * write throws and the operator would otherwise be told the import succeeded,
   * with the raw sample layer silently absent and the bundle possibly deleted by
   * the time anyone notices. Empty on a clean import.
   */
  rawFilesFailed: { file: string; reason: string }[];
  /**
   * Records and baptism sessions written as they came although their fields
   * are not what the store keeps (archive-check.ts), each with its first such
   * field. Empty on a clean import.
   */
  recordsFlagged: Flagged[];
  /** Attendance samples a merge left out because they were not readings. */
  samplesLeftOut: { serviceKey: string; count: number }[];
  /**
   * Item time corrections a MERGE could not keep, per service.
   *
   * A merged run that loses the clash with this box's own takes its correction
   * with it — correct, since the run it described is not the one that survived,
   * but invisible without this. Empty on a clean import and on every replace.
   */
  itemTimeEditsDropped: { serviceKey: string; runs: string[] }[];
  /**
   * Imported services whose records a boot-time close had left half-closed,
   * repaired by the boot repair's rule (see repairBootCloseGaps), which ran at
   * boot before these records were here. `gapRepairFailed` holds the reason
   * when the repair could not run, or the services it could not save.
   */
  gapsRepaired: string[];
  gapRepairFailed: string | null;
}

function pkgVersion(): string {
  try {
    return JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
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
    // No archive dir yet — a box that has not recorded since this shipped. One
    // that is there and cannot be listed fails the export rather than leaving
    // every raw file out of it.
    if (isNotFound(err)) return;
    throw unreadableArchiveFile(root, "", err);
  }
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      await readDirInto(full, `${prefix}${e.name}/`, into);
      continue;
    }
    try {
      into.set(`${prefix}${e.name}`, new Uint8Array(await fs.readFile(full)));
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
  // A Map: entry names come from file names on disk, which an import wrote.
  const files = new Map<string, Uint8Array>();
  await readDirInto(archiveRoot(), "archive/", files);

  // Built from the stores rather than read off disk, so the bundle format stays
  // the same shape regardless of how the stores lay themselves out. (They are one
  // file per service now; they used to be one document for all of them.)
  const encode = (v: unknown) => strToU8(JSON.stringify(v, null, 2));
  files.set("stores/spl-history.json", encode({ services: byKey(await splHistoryStore.listStrict()) }));
  files.set("stores/attendance-history.json", encode({ services: byKey(await attendanceStore.listStrict()) }));
  // RAW records, deliberately — including `itemTimeEdits` rather than the times
  // they resolve to. This bundle round-trips back into the store, so baking an
  // operator's item time correction into the items would make it permanent and
  // take Reset (and a rebuild from events.csv) with it. The History workbook
  // does the opposite and exports the effective times, because that one is a
  // report, not a backup.
  files.set("stores/service-timeline.json", encode({ services: byKey(await serviceTimelineStore.listStrict()) }));
  try {
    files.set("stores/baptism.json", new Uint8Array(await fs.readFile(path.join(getUserDataPath(), "baptism.json"))));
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

  // zipSync takes an object: one with no prototype, for the same reason.
  const entries: Record<string, Uint8Array> = Object.create(null);
  for (const [name, bytes] of files) entries[name] = bytes;
  const zip = zipSync(entries, { level: 6 });
  const findings = exportFindings(files);
  for (const f of findings) console.warn(`[archive] export: ${scrub(f, 600)}`);
  return { zip, findings };
}

/**
 * What importing these files would flag or refuse: the file count, the bytes
 * each file and all of them unpack to, and every record's check. Not the
 * ratio cap (the tightest real file packs about 34 to 1 against 100), and not
 * the 128 MB upload cap, which a heavy install's 104 MB archive stays under.
 */
function exportFindings(files: Map<string, Uint8Array>): string[] {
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
  files: Map<string, Uint8Array>;
  manifest: ArchiveManifest;
  spl: ServiceSplHistory[];
  attendance: ServiceAttendance[];
  timeline: ServiceTimeline[];
  sessions: BaptismSession[];
  flagged: Flagged[];
}

/**
 * Unpack and check everything, so a caller reads only what passed. Throws a
 * readable reason, on an [archive] line, rather than half-reading, for what
 * would corrupt a store: the import writes nothing before this returns, so that
 * refuses the whole archive. inspect runs the same, so an archive it accepts is
 * one import takes.
 */
function open(zip: Uint8Array): Bundle {
  let files: Map<string, Uint8Array>;
  try {
    files = unzipBounded(zip);
  } catch (err) {
    if (err instanceof ArchiveRefusedError) throw err;
    // The realistic mistake is the config snapshot, which is a .json rather than a
    // zip and so never gets as far as the kind check below. Name it here instead of
    // leaving the operator with "not a readable zip" and nowhere to go.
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
function requireStore(files: Map<string, Uint8Array>, name: string): unknown {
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
  for (const r of await splHistoryStore.listStrict()) put("spl", r);
  for (const r of await attendanceStore.listStrict()) put("attendance", r);
  for (const r of await serviceTimelineStore.listStrict()) put("timeline", r);
  return out;
}

/** The same, for the records inside an archive. */
function archiveRecordsByKey(bundle: Bundle): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  const put = (store: string, r: { serviceKey: string }) => {
    const e = out.get(r.serviceKey) ?? {};
    e[store] = r;
    out.set(r.serviceKey, e);
  };
  for (const r of bundle.spl) put("spl", r);
  for (const r of bundle.attendance) put("attendance", r);
  for (const r of bundle.timeline) put("timeline", r);
  return out;
}

/** What an import would do. Writes nothing. */
export async function inspectArchive(zip: Uint8Array): Promise<ImportPlan> {
  const bundle = open(zip);
  const { manifest } = bundle;
  const local = await localServices();
  const services = manifest.services;

  // A service already here is not automatically uninteresting: the archive's copy
  // may hold a longer recording of the same service (a box that stayed up through
  // the whole thing, against one that restarted). Comparing content is what turns
  // "41 already here" into the one number worth acting on.
  const mine = await localRecordsByKey();
  const theirs = archiveRecordsByKey(bundle);
  const differs = (key: string) => canonicalJson(mine.get(key) ?? {}) !== canonicalJson(theirs.get(key) ?? {});

  const present = services.filter((s) => local.has(s.serviceKey));
  const localIds = new Set((await baptismStore.listSessions()).map((s) => s.id));

  return {
    manifest,
    newServices: services.filter((s) => !local.has(s.serviceKey)),
    identicalServices: present.filter((s) => !differs(s.serviceKey)),
    differingServices: present.filter((s) => differs(s.serviceKey)),
    newBaptismSessions: bundle.sessions.filter((s) => !localIds.has(s.id)).length,
  };
}

/**
 * Merge an archive into this install.
 *
 * Read and validate everything first, then write. A corrupt member found halfway
 * through must not leave half a year imported, which is the failure this ordering
 * exists to prevent — so every parse and check happens in `open`, above the first
 * upsert.
 */
export async function importArchive(
  zip: Uint8Array,
  opts: { mode?: ServiceDisposition; replace?: string[]; merge?: string[] } = {},
): Promise<ImportResult> {
  const bundle = open(zip);
  const { files, manifest, spl, attendance, timeline } = bundle;
  const local = await localServices();

  // `mode` is the choice for the whole import; the key lists are a per-service
  // override. The UI sends only the mode — one choice covers everything, and a list
  // of every key would grow past the HTTP header limit on a big archive.
  //
  // Mode applies only to services whose content actually DIFFERS. A service already
  // here and identical has nothing to merge or replace, so it stays skipped — which
  // is also what keeps the result matching the readout the operator agreed to
  // ("50 differ" must not come back as "merged 56").
  const mode = opts.mode ?? "skip";
  const explicitReplace = new Set(opts.replace ?? []);
  const explicitMerge = new Set(opts.merge ?? []);
  const mineByKey = await localRecordsByKey();
  const theirsByKey = archiveRecordsByKey(bundle);
  const contentDiffers = (key: string) =>
    canonicalJson(mineByKey.get(key) ?? {}) !== canonicalJson(theirsByKey.get(key) ?? {});
  const dispositionOf = (key: string): ServiceDisposition => {
    if (explicitReplace.has(key)) return "replace"; // replace wins over merge
    if (explicitMerge.has(key)) return "merge";
    return contentDiffers(key) ? mode : "skip";
  };
  const replace = { has: (k: string) => dispositionOf(k) === "replace" };
  const merge = { has: (k: string) => dispositionOf(k) === "merge" };

  const services = manifest.services;
  const isNew = (k: string) => !local.has(k);
  const touched = services.filter((s) => isNew(s.serviceKey) || replace.has(s.serviceKey) || merge.has(s.serviceKey));
  const touchedKeys = new Set(touched.map((s) => s.serviceKey));
  // A recorder's retry would write its held copy back over what lands here.
  assertSaved("imported over", ...touchedKeys);

  const added = services.filter((s) => isNew(s.serviceKey)).map((s) => s.serviceKey);
  const replaced = services.filter((s) => !isNew(s.serviceKey) && replace.has(s.serviceKey)).map((s) => s.serviceKey);
  const merged = services.filter((s) => !isNew(s.serviceKey) && merge.has(s.serviceKey)).map((s) => s.serviceKey);
  const skipped = services
    .filter((s) => !isNew(s.serviceKey) && !replace.has(s.serviceKey) && !merge.has(s.serviceKey))
    .map((s) => s.serviceKey);

  const localBaptismIds = new Set((await baptismStore.listSessions()).map((s) => s.id));
  const freshSessions = bundle.sessions.filter((s) => !localBaptismIds.has(s.id));
  // The sessions are added last, so a refusal there would come after every
  // record and raw file above was already written.
  const baptismRefused = freshSessions.length > 0 ? baptismStore.refusingSaves() : null;
  if (baptismRefused) throw baptismRefused;

  for (const f of bundle.flagged) console.warn(`[archive] import: ${scrub(describeFlagged(f), 600)}`);
  const samplesLeftOut: { serviceKey: string; count: number }[] = [];

  // ── Write phase: everything below is known-good. ──
  // A merged service fills its gaps from the archive; a new or replaced one takes
  // the archive's record wholesale. See merge-records.ts for what "fill" means.
  const write = async <T extends { serviceKey: string }>(
    incoming: T[],
    get: (k: string) => Promise<T | null>,
    upsert: (r: T) => Promise<void>,
    mergeOne: (mine: T, theirs: T) => T,
  ) => {
    for (const r of incoming) {
      if (!touchedKeys.has(r.serviceKey)) continue;
      if (!merge.has(r.serviceKey)) {
        await upsert(r);
        continue;
      }
      const mine = await get(r.serviceKey);
      await upsert(mine ? mergeOne(mine, r) : r);
    }
  };

  await write(
    spl,
    (k) => splHistoryStore.get(k),
    (r) => splHistoryStore.upsert(r),
    (a, b) => mergeSplRecord(a as never, b as never) as never,
  );
  // Said once the record is saved: a save that fails changed nothing.
  const convertedToRaw = new Set<string>();
  await write(
    attendance,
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
      const key = (a as { serviceKey: string }).serviceKey;
      if (toRaw) convertedToRaw.add(key);
      // Either way the two series were joined as they stood, unshifted: the
      // curve may step where they meet. "implausible": a baseline is wrong.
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
  // A timeline merge can fail to keep a correction: the run it names loses the
  // clash with this box's own, and "fill, never overwrite" takes the correction
  // with it. Reported per service rather than swallowed — it is the operator's
  // work, and an import that quietly discards it looks identical to one that did
  // not have any.
  const itemTimeEditsDropped: { serviceKey: string; runs: string[] }[] = [];
  await write(
    timeline,
    (k) => serviceTimelineStore.get(k),
    (r) => serviceTimelineStore.upsert(r),
    (a, b) => {
      const { record, droppedItemTimeEdits } = mergeTimelineRecord(a as never, b as never);
      if (droppedItemTimeEdits.length) {
        const runs = droppedItemTimeEdits.map((e) => e.itemId + "#" + String(e.sequence));
        itemTimeEditsDropped.push({ serviceKey: (a as { serviceKey: string }).serviceKey, runs });
        console.warn(
          `[archive] import into ${scrub((a as { serviceKey: string }).serviceKey)}: ` +
            `${scrub(droppedItemTimeEdits.length)} item time correction(s) had no run left to apply ` +
            `to after the merge (${scrub(runs.join(", "))}) — dropped.`,
        );
      }
      return record as never;
    },
  );

  // Raw files. A null dir means the service predates the archive and has none.
  // Merging unions rows by timestamp; replacing overwrites the file outright.
  const rawFilesFailed: { file: string; reason: string }[] = [];
  for (const s of touched) {
    if (!s.dir) continue;
    // `s.dir` is the uploaded manifest's claim about where its files go — it is
    // attacker-controlled and never used as a path. The export side always writes
    // serviceDirName(serviceKey, serviceDate), so recomputing it here is identical
    // for any real bundle and immune to a crafted one; `..` in the manifest can no
    // longer walk out of the archive root and drop a file anywhere the service user
    // can write. It stays a plain string match against the zip's entry names.
    const prefix = `archive/${s.dir}/`;
    const dirName = serviceDirName(s.serviceKey, s.serviceDate);
    for (const [name, bytes] of files) {
      if (!name.startsWith(prefix)) continue;
      // basename() alone is not a safe filename. An entry ending in `/..` yields
      // "..", whose join is the archive ROOT — which isInside accepts, and writing
      // to it throws EISDIR partway through an import that has already upserted
      // records, breaking this function's own "validate everything, then write"
      // contract. An entry ending in `/.` yields ".", which writes a FILE where the
      // service's directory belongs, so every later recording for that key fails
      // at mkdir with ENOTDIR. A NUL byte throws outright. None of these need to
      // traverse anywhere to do damage.
      const leaf = path.basename(name);
      if (leaf === "" || leaf === "." || leaf === ".." || leaf.includes("\0")) {
        console.warn(`[archive] skipped a bundle entry with an unusable name: ${scrub(JSON.stringify(name))}`);
        continue;
      }
      const dest = path.join(archiveRoot(), dirName, leaf);
      // Belt and braces: whatever the pieces above did, the result is under root —
      // and strictly under it, never the root itself.
      if (!isInside(archiveRoot(), dest) || path.resolve(dest) === path.resolve(archiveRoot())) continue;
      try {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        let out = new TextDecoder().decode(bytes);
        if (merge.has(s.serviceKey) && name.endsWith(".csv")) {
          let existing = "";
          try {
            existing = await fs.readFile(dest, "utf8");
          } catch (err) {
            // Nothing here yet: take theirs whole. A file that is there and
            // cannot be read is not nothing, and taking theirs whole replaced
            // the rows this box recorded. It fails this member instead.
            if (!isNotFound(err)) throw err;
          }
          // A null merge means the column sets disagree, so the rows cannot be
          // interleaved. Keep what is here rather than produce a ragged file.
          if (existing) out = mergeCsv(existing, out, parseRows, encodeRow) ?? existing;
        }
        // Aside and renamed into place: a merge rewrites a CSV this box recorded,
        // and a write torn halfway (a full card) would otherwise leave the
        // operator's own rows truncated. The appender reopens by path on every
        // append, so a rename cannot strand a live recording's next row.
        await atomicWrite(dest, name.endsWith(".csv") ? out : bytes);
      } catch (err) {
        // One unwritable member must not abort an import whose records are already
        // applied — but swallowing it reported success for work that did not
        // happen. On a full card every write here throws, and the operator was
        // told the import succeeded while the raw sample layer was absent. Record
        // it and let the caller decide what to say.
        const reason = replyText(errorMessage(err));
        // `dest` carries a name out of the uploaded bundle, so it is scrubbed, and kept out of
        // the format string: a `%s` in it would consume the reason and leave the operator
        // with "could not write" and no reason.
        console.error(`[archive] could not write from the bundle: ${scrub(dest)} (${scrubCause(scrubError(err))})`);
        rawFilesFailed.push({ file: path.relative(archiveRoot(), dest), reason });
      }
    }
  }

  // Baptism sessions dedupe on id, not serviceKey: the id is a UUID and one service
  // can hold several sessions.
  //
  // One call, not one per session. addSession re-applies its live cap on every
  // call, so looping here silently deleted the operator's OWN oldest sessions —
  // importing 45 into a box holding 80 destroyed 25 of them, while the result
  // reported only what had been added.
  const baptismSessionsAdded = await baptismStore.addSessions(freshSessions);

  // The boot repair ran before these records were here. Its failure is
  // returned, not thrown: the import itself has landed.
  let gapsRepaired: string[] = [];
  let gapRepairFailed: string | null = null;
  try {
    const repair = await repairArrivedRecords(touchedKeys);
    gapsRepaired = repair.repaired;
    if (repair.waiting) gapRepairFailed = repair.waiting;
    else if (repair.failed.length) gapRepairFailed = `could not save ${repair.failed.length} repaired record(s)`;
  } catch (err) {
    gapRepairFailed = scrubCause(errorMessage(err));
    console.warn(`[archive] import: could not repair the boot-close gaps of the imported records: ${scrubCause(gapRepairFailed)}`);
  }

  return {
    added,
    skipped,
    merged,
    replaced,
    baptismSessionsAdded,
    rawFilesFailed,
    recordsFlagged: bundle.flagged,
    samplesLeftOut,
    itemTimeEditsDropped,
    gapsRepaired,
    // Read by the browser (archive-routes.ts), so no path of the server's; the log above keeps it.
    gapRepairFailed: gapRepairFailed && replyText(gapRepairFailed),
  };
}

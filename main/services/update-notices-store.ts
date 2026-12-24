// Update notices are runtime data so a restore cannot replay or suppress announcements.

import { DataStore } from "./data-store.js";
import { isRecord, isStringList } from "../types/is-record.js";
import type { ReleaseSection } from "./update/release-notes.js";

/** The release the operator has not yet acknowledged. */
export interface JustUpdated {
  /** The version now running. */
  version: string;
  /** What it was before, when that is known. */
  fromVersion: string | null;
  notes: ReleaseSection[];
  lines: string[];
  intro: string | null;
  at: string;
}

export interface UpdateNotices {
  /** Leave null until a client receives the announcement so detection alone cannot mark it delivered. */
  announcedTag: string | null;
  /** Set as an update starts; cleared when the operator dismisses it, or when that
   *  update fails, stalls or is stopped (RunMonitor.withdrawNotice). */
  justUpdated: JustUpdated | null;
  /** Keep notes only for the running release because capture may describe a release that never starts. */
  releaseNotes: KeptReleaseNotes | null;
  /** The release the last update on a checkout set out to install, recorded as it
   *  started. A failed result after `at` is that release's failure (Updater.getStatus). */
  lastAttempt: UpdateAttempt | null;
  /** Every release an update on this checkout set out to install and that does not
   *  yet run here, oldest first: a later run, of another release or of none, never
   *  takes one off. The schedule does not apply a release on this list
   *  (Updater.autoApplyRefusal); it leaves once the release, or a newer one, runs here
   *  built in full (build/.built-rev names the commit it runs). */
  attempted: string[];
  /** When the latest run on this checkout started, a tagged one or not: a result in the
   *  file is that run's, so the last attempt's own result is the file only when this is
   *  its `at`, and the one moved aside before it otherwise. */
  lastRunAt: string | null;
  /** This file was found corrupt and set aside, so what was tried here is not known:
   *  the schedule applies nothing until an update started here records a release
   *  (Updater.autoApplyRefusal). Kept on disk so a restart does not forget it. */
  recordLost: boolean;
}

export interface UpdateAttempt {
  tag: string;
  /** When the run started, ISO. */
  at: string;
  /** The release running when it started, or null when that is no release. */
  from: string | null;
  /** The operator dismissed the notice of its failure. The schedule still does not retry it. */
  dismissed: boolean;
}

/** One release's notes, as What's new draws them. */
export interface KeptReleaseNotes {
  /** The release they belong to: a tag (`v1.28.1`) or a plain version. */
  version: string;
  notes: ReleaseSection[];
  /** A git checkout's commit subjects, used only when `notes` is empty. */
  lines: string[];
  intro: string | null;
}

export const UPDATE_NOTICES_DEFAULT: UpdateNotices = {
  announcedTag: null,
  justUpdated: null,
  releaseNotes: null,
  lastAttempt: null,
  attempted: [],
  lastRunAt: null,
  recordLost: false,
};

function sectionsOf(v: unknown): ReleaseSection[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((s): ReleaseSection[] => {
    if (!isRecord(s) || typeof s.section !== "string" || !isStringList(s.lines)) return [];
    return [{
      section: s.section as ReleaseSection["section"],
      lines: s.lines,
      omitted: typeof s.omitted === "number" ? s.omitted : 0,
      ...(typeof s.note === "string" ? { note: s.note } : {}),
    }];
  });
}

const linesOf = (v: unknown): string[] => (isStringList(v) ? v : []);
const textOf = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** A kept entry as stored, or null when it is not one. */
function keptNotesOf(v: unknown): KeptReleaseNotes | null {
  if (!isRecord(v) || typeof v.version !== "string") return null;
  return { version: v.version, notes: sectionsOf(v.notes), lines: linesOf(v.lines), intro: textOf(v.intro) };
}

function justUpdatedOf(v: unknown): JustUpdated | null {
  if (!isRecord(v) || typeof v.version !== "string") return null;
  return {
    version: v.version,
    fromVersion: textOf(v.fromVersion),
    notes: sectionsOf(v.notes),
    lines: linesOf(v.lines),
    intro: textOf(v.intro),
    at: textOf(v.at) ?? "",
  };
}

function attemptOf(v: unknown): UpdateAttempt | null {
  if (!isRecord(v) || typeof v.tag !== "string" || typeof v.at !== "string") return null;
  return { tag: v.tag, at: v.at, from: textOf(v.from), dismissed: v.dismissed === true };
}

function normalizeNotices(raw: unknown): UpdateNotices {
  if (!isRecord(raw)) return UPDATE_NOTICES_DEFAULT;
  return {
    announcedTag: typeof raw.announcedTag === "string" ? raw.announcedTag : null,
    justUpdated: justUpdatedOf(raw.justUpdated),
    releaseNotes: keptNotesOf(raw.releaseNotes),
    lastAttempt: attemptOf(raw.lastAttempt),
    // A record from before `attempted` existed: its last attempt is the one known.
    attempted: isStringList(raw.attempted) ? raw.attempted : attemptOf(raw.lastAttempt) ? [attemptOf(raw.lastAttempt)!.tag] : [],
    lastRunAt: typeof raw.lastRunAt === "string" ? raw.lastRunAt : (attemptOf(raw.lastAttempt)?.at ?? null),
    recordLost: raw.recordLost === true,
  };
}

export const updateNoticesStore = new DataStore<UpdateNotices>(
  "update-notices.json",
  UPDATE_NOTICES_DEFAULT,
  "runtime",
  { normalize: normalizeNotices },
);

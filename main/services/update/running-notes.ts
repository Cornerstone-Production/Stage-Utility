// Ignore the live update status because it describes the next release.
// Stored notes must name the running version.
// Reading notes never changes justUpdated.

import { errorMessage, fetchFailureMessage } from "../errors.js";
import { releasePageUrl } from "../github-repo.js";
import { replyMessage } from "../reply-error.js";
import { releaseTagOf } from "../release-tags.js";
import { scrub, scrubCause } from "../scrub.js";
import { updateNoticesStore, type JustUpdated, type KeptReleaseNotes } from "../update-notices-store.js";
import { pkgVersion } from "../updater.js";
import { NOTES_CAP, fetchReleaseByTag, fetchReleases, type ReleaseInfo } from "./release-check.js";
import { parseReleaseIntro, parseReleaseSections, type ReleaseSection } from "./release-notes.js";

export type RunningNotes =
  | {
      ok: true;
      /** The running version, as the server reports it (`1.28.1`). */
      version: string;
      releaseUrl: string;
      source: "kept" | "notice" | "fetched";
      notes: ReleaseSection[];
      lines: string[];
      intro: string | null;
      /** Set when fetched notes could not be kept: shown this time, fetched
       *  again next time. */
      keepFailed?: string;
    }
  | {
      ok: false;
      version: string;
      releaseUrl: string;
      /** The failure reason returned in the HTTP reply. */
      reason: string;
    };

/** Seams for tests. The app passes none. */
export interface RunningNotesDeps {
  version?: () => string;
  fetchReleases?: () => Promise<ReleaseInfo[]>;
  fetchReleaseByTag?: (tag: string) => Promise<ReleaseInfo | null>;
  warn?: (line: string) => void;
}

/** Both versions must name the same valid release tag. */
export function sameVersion(a: string, b: string): boolean {
  const tag = releaseTagOf(a);
  return tag !== null && tag === releaseTagOf(b);
}

/** What the kept entry and the after-update notice have in common. */
type StoredNotes = Pick<KeptReleaseNotes, "notes" | "lines" | "intro">;

const hasContent = (n: StoredNotes) =>
  n.notes.length > 0 || n.lines.length > 0 || Boolean(n.intro);

/** Try the list first because the hourly check keeps its ETags warm. */
async function findRelease(tag: string, deps: RunningNotesDeps): Promise<ReleaseInfo | null> {
  const listed = (await (deps.fetchReleases ?? fetchReleases)()).find((r) => r.tag === tag);
  return listed ?? (deps.fetchReleaseByTag ?? ((t: string) => fetchReleaseByTag(t)))(tag);
}

export async function runningReleaseNotes(deps: RunningNotesDeps = {}): Promise<RunningNotes> {
  const version = (deps.version ?? pkgVersion)();
  const tag = releaseTagOf(version);
  const releaseUrl = releasePageUrl(tag);
  const warn = deps.warn ?? ((line: string) => console.warn(scrubCause(line)));

  const stored = await updateNoticesStore.load();
  const ok = (n: StoredNotes, source: "kept" | "notice" | "fetched"): RunningNotes & { ok: true } =>
    ({ ok: true, version, releaseUrl, source, notes: n.notes, lines: n.lines, intro: n.intro });
  const kept = stored.releaseNotes;
  if (kept && sameVersion(kept.version, version) && hasContent(kept)) return ok(kept, "kept");
  const notice = stored.justUpdated;
  if (notice && sameVersion(notice.version, version) && hasContent(notice)) return ok(notice, "notice");

  const fail = (raw: string): RunningNotes => {
    // The reason can quote GitHub's or the network's own words; one scrub serves the log and the reply.
    const why = scrubCause(raw);
    warn(`[updater] could not load the release notes for ${tag ?? `version ${version}`}: ${why}`);
    return { ok: false, version, releaseUrl, reason: why };
  };
  if (!tag) return fail("it is not a release version, so there is no release to read");

  let release: ReleaseInfo | null;
  try {
    release = await findRelease(tag, deps);
  } catch (err) {
    return fail(fetchFailureMessage(err, "api.github.com"));
  }
  if (!release) return fail("GitHub has no release for it");
  const notes = parseReleaseSections(release.body, NOTES_CAP);
  const intro = parseReleaseIntro(release.body);
  if (!notes.length && !intro) return fail("its release notes list no changes");

  const keep: KeptReleaseNotes = { version: tag, notes, lines: [], intro };
  const answer = ok(keep, "fetched");
  try {
    // Update from cur because a Dismiss can land during the fetch.
    await updateNoticesStore.update((cur) => ({ ...cur, releaseNotes: keep }));
    return answer;
  } catch (err) {
    const why = scrubCause(errorMessage(err));
    warn(`[updater] fetched the release notes for ${tag} but could not keep them: ${why}`);
    return { ...answer, keepFailed: replyMessage(err) };
  }
}

/**
 * The after-update notice the dialog may show: only one for the version this
 * server is running. A notice for another version is the leftover of an update
 * that did not land (the server restarted mid-update and the script died with
 * it) or one a later update superseded, so it is dropped, once, with a log line.
 * While the running version is not known, nothing is shown and nothing dropped.
 * A notice whose own version is no release tag ("unknown": the update had no
 * target tag to record) cannot be judged, so it is shown as it always was.
 */
export async function pendingJustUpdated(deps: Pick<RunningNotesDeps, "version" | "warn"> = {}): Promise<JustUpdated | null> {
  const running = (deps.version ?? pkgVersion)();
  const stored = (await updateNoticesStore.load()).justUpdated;
  if (!stored) return null;
  if (releaseTagOf(running) === null) return null;
  const stale = (n: JustUpdated | null): boolean =>
    n !== null && releaseTagOf(n.version) !== null && !sameVersion(n.version, running);
  if (!stale(stored)) return stored;
  let dropped = false;
  await updateNoticesStore.update((cur) => {
    dropped = stale(cur.justUpdated);
    return dropped ? { ...cur, justUpdated: null } : cur;
  });
  if (dropped) {
    (deps.warn ?? console.warn)(`[updater] a notice for ${scrub(stored.version)} was discarded because the server is running ${scrub(running)}`);
  }
  return null;
}

/** Clear the acknowledgement and keep its notes only if they name the running version. */
export async function dismissJustUpdated(runningVersion: string = pkgVersion()): Promise<void> {
  await updateNoticesStore.update((cur) => {
    const n = cur.justUpdated;
    const keep = n && sameVersion(n.version, runningVersion) && hasContent(n);
    return {
      ...cur,
      justUpdated: null,
      releaseNotes: keep
        ? { version: n.version, notes: n.notes, lines: n.lines, intro: n.intro }
        : cur.releaseNotes,
    };
  });
}

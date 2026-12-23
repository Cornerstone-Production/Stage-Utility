// A release can be published before it is installable.
// Its tarball assets and Homebrew tap formula can both lag the release.

import * as fs from "node:fs";
import * as path from "node:path";

import type { UpdateStatus } from "../../types/stage.js";
import { APP_ROOT } from "../app-root.js";
import { getUserDataPath } from "../app-paths.js";
import { readCapped } from "../capped-download.js";
import { errorMessage } from "../errors.js";
import { compareTags, parseTag, releaseTagOf } from "../release-tags.js";
import { OutageLog } from "../repeat-log.js";
import { replyText } from "../reply-error.js";
import { scrub, scrubCause } from "../scrub.js";
import { logUpdateEvent } from "../update-log.js";
import { detectTrack } from "./detect-track.js";
import { FORMULA } from "./homebrew-strategy.js";
import type { InstallKind } from "./install-kind.js";
import { packagedUpdateStatus, type ReleaseInfo } from "./release-check.js";

/** The archive name build-artifacts.sh publishes for a platform. */
export function platformAsset(version: string, platform: NodeJS.Platform, arch: string): string | null {
  const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : platform === "win32" ? "win" : null;
  if (!os) return null;
  // Only the two architectures the release workflow builds; win ships x64 only.
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  if (!cpu) return null;
  if (os === "win" && cpu !== "x64") return null;
  return `stage-utility-${version}-${os}-${cpu}.tar.gz`;
}

/** Can a one-line-installer box install this release right now? */
export function tarballInstallable(
  release: ReleaseInfo,
  platform: NodeJS.Platform,
  arch: string,
): boolean {
  const tag = releaseTagOf(release.tag);
  const want = tag && platformAsset(tag.slice(1), platform, arch);
  if (!want) return false;
  // Exact membership, including the empty case: a release with no archives
  // attached is precisely the window this exists for — published, not yet
  // uploaded — and "install it anyway" is a 404. The API always sends an
  // assets array, so empty means empty rather than unknown.
  return release.assets.includes(want);
}

/**
 * Can a Homebrew box install this release right now?
 *
 * The tap carries ONE version per formula, so anything newer than the formula
 * is not installable — that is the whole tap-lag window.
 */
export function homebrewInstallable(release: ReleaseInfo, formulaVersion: string | null): boolean {
  if (!formulaVersion) return true; // could not read the tap — do not invent a block
  const formulaTag = releaseTagOf(formulaVersion);
  const formula = formulaTag ? parseTag(formulaTag) : null;
  const rel = parseTag(release.tag);
  if (!formula || !rel) return true;
  // The same comparator the rest of the updater orders releases with, so the
  // tap-lag window can never disagree with what "newer" means elsewhere.
  return compareTags(rel, formula) <= 0;
}

const TAP_REPO = "Cornerstone-Production/homebrew-stage-utility";

/** Where the tap keeps each track's formula. */
export function tapFormulaUrl(formula: string): string {
  return `https://raw.githubusercontent.com/${TAP_REPO}/main/Formula/${formula}.rb`;
}

/** A formula is about 3 KB; anything near this is not a formula. */
export const TAP_FORMULA_MAX_BYTES = 64 * 1024;

/** What reading the tap found: the version, or why there is none. */
export type TapRead = { version: string; failure: null } | { version: null; failure: string };

/** The fetch the tap read needs: a real Response, so the body can be capped. */
export type TapFetch = (url: string, init: { redirect: "error"; signal: AbortSignal }) => Promise<Response>;

/**
 * The version the tap would install right now, or why it cannot be read.
 *
 * Read from the tap over HTTP rather than from the local clone: the clone is
 * only refreshed by `brew update`, so a stale one would report a lag that is
 * not real (or miss one that is). A failure carries no version — an unreadable
 * tap must never manufacture a "still building" warning — and is returned for
 * the caller to log. Redirects are refused (raw.githubusercontent.com answers
 * the formula directly) and the body is capped.
 */
export async function fetchTapVersion(formula: string, doFetch: TapFetch = fetch): Promise<TapRead> {
  try {
    const res = await doFetch(tapFormulaUrl(formula), { redirect: "error", signal: AbortSignal.timeout(10_000) });
    // The status as a whole number of our own, never text from the response: this
    // line goes into update.log, which keeps nothing the network chose.
    if (!res.ok) return { version: null, failure: `the tap answered ${res.status | 0}` };
    const body = await readCapped(res, TAP_FORMULA_MAX_BYTES);
    if (!body) return { version: null, failure: `the formula is over ${TAP_FORMULA_MAX_BYTES / 1024} KB` };
    const version = /^\s*version\s+"([^"]+)"/m.exec(body.toString("utf8"))?.[1];
    return version ? { version, failure: null } : { version: null, failure: "the formula has no version line" };
  } catch (err) {
    return { version: null, failure: errorMessage(err) };
  }
}

/** Where the updater records the track it last launched an update on: the data
 *  dir outlives every release, which is the point of the record. */
export const trackRecordFile = (): string => path.join(getUserDataPath(), "update-track");

function recordedTrack(): string | null {
  try {
    return fs.readFileSync(trackRecordFile(), "utf8").trim() || null;
  } catch {
    return null; // never written: an older install, or a fresh one
  }
}

interface PackagedIo {
  fetchReleases(): Promise<ReleaseInfo[]>;
  /** The Homebrew tap's HTTP read. Tests only. */
  fetchTap?: TapFetch;
}

/**
 * The check on a packaged install (tarball or Homebrew, or anything that is not
 * a checkout): no repository to fetch, so the track comes from the install and
 * what is newest from the releases API, the source install.sh resolves against.
 */
export class PackagedCheck {
  /** The Homebrew tap read's failures, logged once per stretch. */
  private readonly tapOutage = new OutageLog();

  constructor(
    private readonly kind: InstallKind,
    private readonly io: PackagedIo,
  ) {}

  /** The status fields a check sets, and the error it reports. Never throws. */
  /** `fetchReleases` is this check's own read, when the caller notes its failure per
   *  check (Updater); the constructor's otherwise. */
  async check(version: string, fetchReleases: () => Promise<ReleaseInfo[]> = () => this.io.fetchReleases()): Promise<{ fields: Partial<UpdateStatus>; error: string | null }> {
    // Derived from the install, never defaulted: a confidently wrong track is worse than none.
    const { track, source } = detectTrack({ kind: this.kind, appRoot: APP_ROOT, version, gitBranch: null, recorded: recordedTrack() });
    const fields = { isGitRepo: false, branch: track, trackSource: source, currentSha: null, currentDate: null };
    if (!track) {
      return {
        fields,
        error:
          "Could not tell which update track this install follows, so there is " +
          "nothing to compare against. Reinstall with the documented installer.",
      };
    }
    try {
      const releases = await fetchReleases();
      return { fields: { ...fields, ...packagedUpdateStatus(releases, track, version, await this.installable(track)) }, error: null };
    } catch (err) {
      // As a failed `git fetch` on a checkout: report it, keep the last numbers.
      console.warn(`[updater] the release check failed: ${scrubCause(errorMessage(err))}`);
      return { fields, error: replyText(errorMessage(err)) };
    }
  }

  /** Whether this box can install a given release right now: its archive is
   *  uploaded (tarball), or the tap has caught up to it (Homebrew). */
  async installable(track: string): Promise<(r: ReleaseInfo) => boolean> {
    if (this.kind === "homebrew") {
      const tap = await fetchTapVersion(track === "beta" ? FORMULA.beta : FORMULA.main, this.io.fetchTap);
      this.reportTap(tap.failure);
      return (r) => homebrewInstallable(r, tap.version);
    }
    if (this.kind === "tarball") return (r) => tarballInstallable(r, process.platform, process.arch);
    return () => true;
  }

  /** Say when the tap cannot be read, once per stretch of failures (with a
   *  reminder if it goes on), and when it reads again. */
  private reportTap(failure: string | null): void {
    const now = Date.now();
    if (failure) {
      const d = this.tapOutage.fail("tap", failure, now);
      if (d.log) logUpdateEvent(`could not read the Homebrew tap's formula version (${scrub(failure)}); no release is held back for it${d.note}`);
    } else {
      const d = this.tapOutage.ok("tap", now);
      if (d.log) logUpdateEvent(`reads the Homebrew tap's formula version again${d.note}`);
    }
  }
}

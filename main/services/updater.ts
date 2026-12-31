// updater.ts — In-app self-update over git.
//
// The server runs from a git checkout (systemd/launchd/NSSM run `node --import
// tsx server.ts` from the repo root). This service:
//   - resolves the newest release tag on the track and checks whether we're on it,
//   - applies an update by spawning a detached script that does
//     `fetch → fast-forward to that tag → npm ci → npm run build` and then kills
//     this process, so the service manager restarts it with the new build.
//
// TAGS, NOT THE BRANCH TIP. The release workflow runs lint, type-check, tests and
// build before it tags, so a tag is verified code. The branch tip is whatever
// merged most recently — it may still be in CI, or may have failed it. Following
// the tip meant a red build could land on a stage display minutes after a merge.
//
// A track with no tags at all (a fork, or a branch that has never released) has
// nothing signed to move to: the update script refuses to follow its tip unless a
// person runs it by hand with STAGE_UPDATE_ALLOW_UNSIGNED=1 (scripts/update-gate.ts),
// and says so on an [update] line rather than doing nothing silently.
//
// Degrades gracefully when this isn't a git checkout (isGitRepo:false → the UI
// tells the operator to update from the CLI).

import { execFile, spawn } from "node:child_process";
import { errorMessage } from "./errors.js";
import { replyText } from "./reply-error.js";

import { APP_ROOT } from "./app-root.js";
import { clockWithDayOf } from "./app-timezone.js";
import { pkgVersion, readInstalledVersion } from "./app-version.js";
import { updateNoticesStore, type UpdateAttempt, type UpdateNotices } from "./update-notices-store.js";
import { setAsideCopies } from "./data-store.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

import type { UpdateStatus } from "../types/stage.js";
import { getUserDataPath } from "./app-paths.js";
import { serverPort } from "./server-port.js";
import { detectInstallKind, type InstallKind } from "./update/install-kind.js";
import { fetchReleaseByTag, fetchReleases, fetchTagCommit, readFailureOf, type ReleaseInfo } from "./update/release-check.js";
import { PackagedCheck, trackRecordFile, type TapFetch } from "./update/package-availability.js";
import { CheckoutCheck, TagFetchError, TagListError } from "./update/git-strategy.js";
import { selectStrategy, type UpdateStrategy } from "./update/strategy.js";
import { isThisRunsResult, RunMonitor, type RunDeps, type RunStep } from "./update/run-monitor.js";
import { pinnedDepsFor, restorePinnedLineEnds, type PinnedDeps, type PinnedResult } from "./update/pinned-line-ends.js";
import { exitForRestart, selfRecovers } from "./update/relaunch.js";
import { answerExitForUpdate, EXIT_ACCEPTED, ExitTicket } from "./update/exit-for-update.js";
import { COMEBACK_WAIT_SEC, EXIT_WAIT_SEC } from "./exit-bound.js";
import type http from "node:http";
import { UPDATE_SCRIPT_SPAWN } from "./update/spawn-options.js";

import { broadcast } from "./broadcaster.js";
import { plural } from "./plural.js";
import { compareTags, FIRST_SIGNED, latestOnTrack, parseTag, releaseTagOf, type ParsedTag } from "./release-tags.js";
import { Refused } from "./refused.js";
import { logUpdateEvent, updateLogPath } from "./update-log.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";
import { autoApplyWaitSentence } from "./update/availability.js";
import type { AutoApplyBlocked } from "../types/state.js";

const execFileAsync = promisify(execFile);

// main/services/updater.ts → repo root is two levels up.
const REPO_ROOT = APP_ROOT;

// Update tracks the operator may switch between in-app (git branches on origin).
// "main" = stable/production, "beta" = pre-release test track.
const TRACKS = ["main", "beta"];

// Lives in app-version.ts so the config snapshot and the data archive read it the
// same way; re-exported because the rest of the app has always imported it here.
export { pkgVersion };

/** Seams for tests: a fake git and a canned releases response let a test drive
 *  the REAL checkForUpdate path as a packaged install, on a machine that is a
 *  checkout. The app itself constructs the singleton below with no deps. */
interface UpdaterDeps extends RunDeps {
  git?: (args: string[], timeoutMs?: number) => Promise<string>;
  fetchReleases?: typeof fetchReleases;
  /** One release by its tag. Tests only; with only fetchReleases given, it answers from that list. */
  fetchReleaseByTag?: (tag: string) => Promise<ReleaseInfo | null>;
  /** The Homebrew tap's HTTP read. Tests only. */
  fetchTap?: TapFetch;
  /** The commit GitHub names for a tag. Tests only. */
  fetchTagCommit?: (tag: string) => Promise<string>;
  version?: () => string;
  /** Replaced in tests so the real polling path can run without launching an
   *  installer. Production always uses node's spawn. */
  spawn?: typeof spawn;
  /** The raw git and file reads update/pinned-line-ends.ts needs. Tests only;
   *  production uses the checkout at the app root. */
  pinned?: PinnedDeps;
  /** Whether a file exists, for the strategy (brew's path). Tests only. */
  exists?: (p: string) => boolean;
}

/*
 * UPDATE FAILURE POINTS: what each point of failure in an update leaves, on the next boot, on
 * a checkout and a packaged install (Homebrew, the one-line installer) alike. The rule that
 * makes every row true: the hold is derived from the attempt record (written before
 * anything starts), not from the result file. An attempt with no result of its own, no
 * script running and no finished install of its release is a failed or unfinished update
 * of that release (Updater.failedUpdate). A finished install is, on a checkout, a
 * build/.built-rev naming the commit it runs; on a packaged install, the release its
 * install folder names (VERSION) being the one it runs.
 *
 * | Fails                                        | Held, offered with Try again | A release that installed shown as failed |
 * |----------------------------------------------|------------------------------|------------------------------------------|
 * | the record's write                           | no run starts; the last failure stays held as it was | no |
 * | moving the last result aside (prepare)       | no run starts; record put back; held as it was | no |
 * | plan() or the spawn                          | record and last result put back; held as it was | no |
 * | either put-back as well                      | held (as unfinished, or by the restored result) | no |
 * | following the spawned script                 | the run goes on against its record; held if it fails | no |
 * | the script fails                             | held, with its reason | no |
 * | the script dies, the server up               | updating until the stall mark; then held | no |
 * | the stall mark's write                       | held as unfinished (no result is needed) | no |
 * | the host, before the script reports          | held as unfinished | no |
 * | the host, after a failed result              | held, with its reason | no |
 * | the host, after a good result                | not held: it installed | no |
 * | the host, after build/.built-rev, before the result | not held: the reboot runs it, built in full | no |
 * | the host, after the build, before build/.built-rev | held as unfinished: the record of a finished build is what says it installed | no |
 * | the build, then a restart onto the moved tree | held: running its code is no install without its finished build | no |
 * | a later run that names no release (a track switch whose tags cannot be read) | held: the record is untouched, and the attempt's result is the one that run moved aside | no |
 * | the first check after a restart, offline     | held until a check completes; the build record is read before the network | no |
 * | the record's file, found corrupt             | held until an update started here records a release, a restart included (recordLost) | no |
 * | the clock, stepped back during the run       | held with its reason: the file's result is the latest run's by the record (lastRunAt), not by its time | no |
 */

/** A launch whose script was spawned and then could not be followed: the attempt
 *  record stays, since the script runs and reports against it. */
class SpawnedError extends Error {}

/** What a run's record replaced, for the put-back when its launch throws. */
type RecordedRun = Pick<UpdateNotices, "lastAttempt" | "attempted" | "lastRunAt" | "recordLost">;

/** How many releases tried here the record keeps: a long run of failures holds the
 *  newest ones, and an older one is no longer what the schedule would apply. */
const ATTEMPTED_KEPT = 10;

/** The update record's name in the data folder, as the operator is told it. */
const NOTICES_FILE = "update-notices.json";

/** An OS error as the operator reads it, its code and short text (`EACCES: permission
 *  denied`), found down the cause chain; never the path the OS appends. */
function osError(err: unknown): string {
  let code: string | null = null;
  let e: unknown = err;
  for (let depth = 0; e && depth < 6; depth++) {
    const m = /^([A-Z][A-Z0-9_]+): ([^,\n]+)/.exec(errorMessage(e));
    if (m) return scrub(`${m[1]}: ${m[2].trim()}`, 120);
    const own = (e as NodeJS.ErrnoException).code;
    if (!code && typeof own === "string" && /^E[A-Z0-9]+$/.test(own)) code = own;
    e = (e as { cause?: unknown }).cause;
  }
  return code ?? scrubCause(errorMessage(err)).slice(0, 120);
}

interface CheckStamp {
  at: string | null;
  failure?: { cause: NonNullable<UpdateStatus["checkIncomplete"]>["cause"]; status?: number; text: string };
}

/** What could not be done, for the [updater] line said when a check first fails. */
const CANNOT_CHECK: Record<NonNullable<UpdateStatus["checkIncomplete"]>["cause"], string> = {
  "no-answer": "GitHub's releases could not be read; nothing new is offered until they can",
  error: "GitHub's releases could not be read; nothing new is offered until they can",
  "rate-limit": "GitHub's releases could not be read; nothing new is offered until they can",
  unreadable: "GitHub's releases could not be read; nothing new is offered until they can",
  fetch: "the release tags could not be fetched; nothing new is offered until they can",
  tags: "the release tags could not be read; nothing new is offered until they can",
  check: "the update check failed; nothing new is offered until one completes",
};

/** What a write that asks to hold the restart is told where the update restarts the server itself. */
export const CANNOT_DEFER_RESTART = "An update on this install restarts the server when it installs, so it cannot wait for you to restart.";

export class Updater {
  /** How this copy was installed, and the strategy that updates it: fixed for
   *  the life of the process, so resolved once. */
  private readonly kind: InstallKind;
  private readonly strategy: UpdateStrategy | null;

  constructor(private readonly deps: UpdaterDeps = {}) {
    this.kind = detectInstallKind(process.env, REPO_ROOT, fs.existsSync);
    this.strategy = selectStrategy(this.kind, process.platform, deps.exists);
    this.checkout = new CheckoutCheck({
      git: (args, timeoutMs) => this.git(args, timeoutMs),
      fetchReleases: () => this.fetchReleases(null),
      fetchReleaseByTag: (tag) => this.fetchReleaseByTag(null, tag),
      running: () => this.version(),
      attempted: () => updateNoticesStore.peek()?.lastAttempt?.tag ?? null,
    });
    this.packaged = new PackagedCheck(this.kind, {
      fetchReleases: () => this.fetchReleases(null),
      fetchTap: deps.fetchTap,
    });
    this.monitor = new RunMonitor(
      {
        run: () => this.status,
        set: (phase, step) => {
          this.status = { ...this.status, phase, step };
          this.broadcast();
        },
        broadcast: () => this.broadcast(),
        restartPending: () => this.isRestartPending(),
      },
      deps,
    );
  }

  /** The running update script, from spawn to exit. */
  private readonly monitor: RunMonitor;

  /** The token the running update script asks this server to stop with (exit-for-update.ts). */
  private readonly exitTicket = new ExitTicket();

  /** The check on a packaged install, which keeps the tap's outage log. */
  private readonly packaged: PackagedCheck;

  /** The check on a checkout, which keeps its own once-per-stretch log state. */
  private readonly checkout: CheckoutCheck;

  // pkgVersion() directly, NOT this.version(): field initializers run before
  // parameter properties are assigned, so reading `this.deps` here crashes.
  // Harmless to skip the seam — this initial value is never observed, because
  // getStatus() overwrites `version` on every read.
  private status: Omit<UpdateStatus, "step"> & { step: RunStep } = {
    isGitRepo: false,
    branch: null,
    tracks: TRACKS,
    version: pkgVersion(),
    currentSha: null,
    currentDate: null,
    behind: 0,
    behindUserFacing: 0,
    latestSha: null,
    latestDate: null,
    changelog: [],
    lastCheckedAt: null,
    phase: "idle",
    step: null,
    restartPending: false,
    lastResult: null,
    error: null,
  };

  private version(): string {
    return this.deps.version ? this.deps.version() : pkgVersion();
  }

  /** Before the dirty-tree check: a file pinned `-text` that differs only in its
   *  line ends is put back rather than blocking every update (see
   *  update/pinned-line-ends.ts). What it restored and what failed are returned;
   *  the caller says both and goes on to the dirty-tree check, which refuses a
   *  tree that is still dirty. */
  private restorePinned(): Promise<PinnedResult> {
    return restorePinnedLineEnds(this.deps.pinned ?? pinnedDepsFor(REPO_ROOT));
  }

  /** Say what restorePinned did: what it put back, and each path it could not. */
  private reportPinned(r: PinnedResult): void {
    if (r.restored.length > 0) {
      logUpdateEvent(`checked out ${r.restored.join(", ")} again: only its line ends differed from git, which .gitattributes pins`);
    }
    for (const f of r.failed) {
      logUpdateEvent(`could not check ${f.file || "the modified files"} for line ends .gitattributes pins: ${f.error}`);
    }
  }

  /** Written by the update script when it applied a build but deliberately did
   *  NOT restart. Its presence is what makes "restart pending" survive polling. */
  private restartPendingFile(): string {
    return path.join(getUserDataPath(), "update-restart-pending");
  }

  /**
   * Is THIS DIRECTORY a checkout — not merely inside somebody's? The single
   * predicate for "packaged or not", shared by the check and the track-switch
   * pin so the two can never disagree about what kind of install this is.
   *
   * No checkout is an answer git gives (`not a git repository`) or no git at all
   * (ENOENT). Any other failure says nothing either way and throws: read as packaged, a
   * checkout whose build did not finish would read as installed, since a packaged install
   * reads what finished from its version file, not build/.built-rev.
   */
  private async isCheckout(): Promise<boolean> {
    // No `.git` here: not a checkout, and git is not asked. A packaged install's git can
    // be anything (macOS's xcrun stub with no Command Line Tools, a parent repository
    // owned by someone else), and its failure must not stop that install updating.
    if (!fs.existsSync(path.join(REPO_ROOT, ".git"))) return false;
    let top: string;
    try {
      top = await this.git(["rev-parse", "--show-toplevel"]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT" || /not a git repository/i.test(errorMessage(err))) return false;
      throw new Error(`Could not tell whether this install is a git checkout (git rev-parse --show-toplevel): ${errorMessage(err)}`, { cause: err });
    }
    if (top === "") return false;
    // realpath, not resolve: --show-toplevel dereferences symlinks (macOS's
    // /var IS one), so a literal comparison calls a real checkout packaged.
    // Same comparison as server-version.ts — 2 sites, both fixed together.
    try {
      return fs.realpathSync(top) === fs.realpathSync(REPO_ROOT);
    } catch {
      return false; // a path that cannot be resolved is not this checkout
    }
  }

  private async git(args: string[], timeoutMs = 60_000): Promise<string> {
    if (this.deps.git) return this.deps.git(args, timeoutMs);
    const { stdout } = await execFileAsync("git", args, { cwd: REPO_ROOT, timeout: timeoutMs });
    return stdout.trim();
  }

  /** The last check could not be completed: since when, why, and when one last was.
   *  The one fact the schedule reads to apply nothing (auto-apply-gate.ts). */
  private checkIncomplete: UpdateStatus["checkIncomplete"] = undefined;
  private lastCompleteAt: string | null = null;
  /** Every read of GitHub's releases: the list, and one release by its tag. A read
   *  inside a check is given that check's stamp, so its failure is noted there and
   *  nowhere else; one outside a check (a track switch's) passes none and changes no
   *  state. */
  private fetchReleases(stamp: CheckStamp | null): Promise<ReleaseInfo[]> {
    return this.readGitHub(stamp, () => (this.deps.fetchReleases ?? fetchReleases)());
  }

  /** One release by its tag, for a newer tag the list's page does not show. */
  private fetchReleaseByTag(stamp: CheckStamp | null, tag: string): Promise<ReleaseInfo | null> {
    const fromSeam = this.deps.fetchReleaseByTag ??
      (this.deps.fetchReleases ? async (t: string) => (await this.deps.fetchReleases!()).find((r) => r.tag === t) ?? null : null);
    return this.readGitHub(stamp, () => (fromSeam ?? fetchReleaseByTag)(tag));
  }

  private async readGitHub<T>(stamp: CheckStamp | null, read: () => Promise<T>): Promise<T> {
    try {
      const value = await read();
      if (stamp) stamp.at ??= new Date().toISOString();
      return value;
    } catch (err) {
      if (stamp) {
        stamp.at ??= new Date().toISOString();
        stamp.failure ??= { ...readFailureOf(err), text: errorMessage(err) };
      }
      throw err;
    }
  }

  /**
   * Whether this check could be completed, decided once it is over from the first
   * thing that failed in it (a fetch of the tags, a read of GitHub, anything else the
   * check threw), never per read. While it could not, nothing new is offered and the
   * schedule applies nothing. Said on [updater] when it changes, never per check.
   */
  private noteCheck(stamp: CheckStamp): void {
    const failed = stamp.failure;
    if (!failed) {
      if (this.checkIncomplete) logUpdateEvent("updates can be checked again; checking for updates as usual");
      this.checkIncomplete = undefined;
      this.lastCompleteAt = stamp.at ?? new Date().toISOString();
      return;
    }
    if (!this.checkIncomplete) logUpdateEvent(`cannot check for updates: ${CANNOT_CHECK[failed.cause]} — ${scrubCause(failed.text)}`);
    // The cause shown is the latest one; the line above is said once per stretch.
    const { text: _text, ...why } = failed;
    this.checkIncomplete = { since: this.checkIncomplete?.since ?? stamp.at ?? new Date().toISOString(), lastCompleteAt: this.lastCompleteAt, ...why };
  }

  /** The strategy, when this install can update through it right now, else why
   *  not. Asked again on every use: brew or the update script can appear or
   *  vanish. Asked of the strategy, not isGitRepo: a packaged install updates. */
  private ready(): { strategy: UpdateStrategy; reason: null } | { strategy: null; reason: string } {
    if (!this.strategy) {
      return {
        strategy: null,
        reason:
          `Could not tell how this copy was installed (detected "${this.kind}"), so there is no ` +
          "safe way to update it in place. Update from the command line on the server.",
      };
    }
    const ok = this.strategy.canApply();
    return ok.ok ? { strategy: this.strategy, reason: null } : { strategy: null, reason: ok.reason };
  }

  /** False where the update restarts the server itself (Homebrew): "restart when I say" cannot be kept there. */
  canDeferRestart(): boolean {
    return this.strategy?.canDeferRestart ?? true;
  }

  /** Cached status (no network). Refreshes the local bits (sha, result file). */
  getStatus(): UpdateStatus {
    const ready = this.ready();
    const lastResult = this.monitor.readResult();
    const failedUpdate = this.failedUpdate(lastResult);
    const step = this.status.phase === "updating" ? this.status.step : null;
    const status: UpdateStatus = {
      ...this.status,
      canUpdate: ready.strategy !== null,
      updateBlockedReason: ready.reason,
      // Reported alongside the version because the UI has to warn BEFORE an
      // action that exits, not after — by then the server is gone and there is
      // nothing left to deliver a message with.
      selfRecovers: selfRecovers(this.kind),
      ...(this.canDeferRestart() ? {} : { canDeferRestart: false }),
      version: this.version(),
      ...(step === "pages" ? { step: "pull", pages: true } : { step }),
      restartPending: this.monitor.restartWaits || this.isRestartPending(),
      lastResult,
      ...(failedUpdate ? { failedUpdate } : {}),
      ...(this.checkIncomplete ? { checkIncomplete: this.checkIncomplete } : {}),
    };
    const blocked = this.autoApplyRefusal(status, lastResult);
    return blocked ? { ...status, autoApplyBlocked: blocked } : status;
  }

  /**
   * The failure of the last update started here: a failed result written
   * since it started. The result file is the verdict and the notices store names
   * the release, so both outlive a restart; a successful run replaces the result.
   */
  private failedUpdate(result: UpdateStatus["lastResult"]): UpdateStatus["failedUpdate"] {
    const notices = updateNoticesStore.peek();
    const attempt = notices?.lastAttempt;
    if (!attempt) return undefined;
    const own = this.ownResult(attempt, notices?.lastRunAt ?? null, result);
    // Succeeded, or failed before trying anything against the release (untried): the
    // result, not this notice, says why.
    if (own?.ok || own?.untried) return undefined;
    if (!own) {
      // Still running, or about to: not failed yet.
      if (this.launching || this.status.phase === "updating" || this.monitor.running()) return undefined;
      // Installed and running, built in full: only its result was lost.
      if (releaseTagOf(this.version()) === attempt.tag && this.runsInstalled()) return undefined;
      // Whether it installed cannot be read yet: nothing is claimed either way (the
      // schedule is held all the same, autoApplyRefusal).
      if (releaseTagOf(this.version()) === attempt.tag && this.builtForHead === null && this.builtRecordUnread === null) return undefined;
    }
    // Every other case is a failed or unfinished update of that release: held from the
    // schedule and offered with Try again (the UPDATE FAILURE POINTS table, above the class).
    // Running the failed release's code (a restart onto the moved tree) while the
    // last finished build is not of it: the pages are still the release it left.
    // An unreadable build record cannot tell: the pages only may be the earlier ones.
    const runsIt = releaseTagOf(this.version()) === attempt.tag;
    const unsure = runsIt && this.knownCheckout === true && this.builtForHead === null && this.builtRecordUnread !== null;
    const halfInstalled = runsIt && (this.builtForHead === false || unsure);
    return {
      tag: attempt.tag,
      failedAt: own?.finishedAt ?? attempt.at,
      dismissed: attempt.dismissed,
      ...(own ? {} : { unfinished: true as const }),
      ...(halfInstalled ? { halfInstalled: { pagesFrom: attempt.from, ...(unsure ? { unsure: true as const } : {}) } } : {}),
    };
  }

  /**
   * The attempt's own result. The latest run moved the one before it aside before its
   * spawn (RunMonitor.prepare), so the file is that run's whatever its clock says: the
   * attempt's own when the latest run was the attempt's (lastRunAt is its `at`). When a
   * later run recorded no release (a tagless track switch), the attempt's result is the
   * one that run moved aside, if it is from after the attempt started.
   */
  private ownResult(attempt: UpdateAttempt, lastRunAt: string | null, result: UpdateStatus["lastResult"]): UpdateStatus["lastResult"] {
    if (lastRunAt === null || lastRunAt === attempt.at) return result;
    const before = this.monitor.readPreviousResult();
    return before && isThisRunsResult(before.finishedAt, Date.parse(attempt.at)) ? before : null;
  }

  /**
   * THE AUTO-APPLY INVARIANT. The schedule applies the release on offer only when it
   * can positively read that this release has not already failed or been left
   * unfinished here. Anything it cannot read refuses, with why: the update record set
   * aside as corrupt (until the store is written whole again), a check that could not
   * be completed, a build record that could not be read, a failed result that names no
   * release, or the release itself on the list of those tried here and not running (a
   * failed or unfinished one, or one installed and waiting for its restart). Every
   * automatic apply goes through this (stage-controller.ts updateCheckTick, via
   * UpdateStatus.autoApplyBlocked and auto-apply-gate.ts); the operator's Update now and
   * Try again never do, and work in every one of these states. What clears each: a check
   * that completes, a build record that reads, the next update the operator starts
   * here (which writes the record whole), or a newer release than any tried here.
   */
  private autoApplyRefusal(status: UpdateStatus, result: UpdateStatus["lastResult"]): UpdateStatus["autoApplyBlocked"] {
    // Every clause below is asked again for a scheduled run by recordAttempt, after its awaits.
    // The same on every install kind: a packaged install records its attempts and reads its
    // install record (VERSION) as a checkout reads build/.built-rev (readLocal).
    const notices = updateNoticesStore.peek();
    const io = this.recordIoBlock();
    if (io) return io;
    if (this.setAsideOnly) return { why: "setaside" };
    if ((updateNoticesStore.loadedFromCorrupt && !this.recordRewritten) || notices?.recordLost) return { why: "record" };
    if (status.checkIncomplete) return { why: "check" };
    // Nothing read yet since start. Defence only: the tick never reaches it, since its
    // check reads these first and a read that fails leaves the check incomplete (above).
    // A status read before any check (the card on a fresh start, a scheduled apply's
    // second look) does.
    if (this.knownCheckout === null || notices === null) return { why: "check" };
    if (this.knownCheckout && this.builtForHead === null) return { why: "build" };
    const target = status.targetTag;
    // Tried here, and not running built in full: a restart onto a half-built tree runs the
    // release's code without its finished build, and is no install of it.
    const installed = releaseTagOf(this.version()) === target && this.runsInstalled();
    if (target && (notices.attempted.includes(target) || status.failedUpdate?.tag === target) && !installed) {
      const own = notices.lastAttempt?.tag === target ? this.ownResult(notices.lastAttempt, notices.lastRunAt, result) : null;
      // A run that failed before trying the release (untried) is no failure of it: tried again.
      if (!own || (!own.ok && !own.untried)) return { why: "failed", tag: target };
      if (own.untried) this.sayUntried(target, own);
      // Installed by its own run and waiting for the restart: not failed, and not to be rebuilt.
      if (own.ok && status.restartPending) return { why: "restart", tag: target };
      // Its run reported success, yet this process neither runs it nor waits to restart into
      // it: the run installed another release (a Homebrew upgrade installs the tap's, whatever
      // was asked). Nothing about this one failed, so it is not held.
    }
    // A failed result no attempt names. On a packaged install, one from before the release
    // it runs was installed is a run this install has moved past (upgraded outside the app,
    // whose runs recorded no attempts until this release): not held.
    const movedPast = this.installedAt !== null && Date.parse(result?.finishedAt ?? "") < this.installedAt;
    if (result && !result.ok && !notices.lastAttempt && !movedPast) return { why: "orphan" };
    return undefined;
  }

  /** The untried result last said on [updater], by when it finished, so each is said once. */
  private untriedSaid: string | null = null;

  /** Say why a release whose last run failed before trying it is applied again. */
  private sayUntried(tag: string, own: NonNullable<UpdateStatus["lastResult"]>): void {
    if (this.untriedSaid === own.finishedAt) return;
    this.untriedSaid = own.finishedAt;
    const why = (own.log ?? "").split("\n").filter((l) => l.trim()).pop() ?? "no reason given";
    logUpdateEvent(`the last update to ${tag} failed before it tried anything (${scrubCause(why).slice(0, 300)}); not held: the schedule tries it again`);
  }

  /** A release tried here leaves the list once it, or a newer release, runs here built
   *  in full, unless it is the failure on show. A write that fails throws, and leaves the
   *  list as it was: holding more, never less. */
  private async pruneAttempted(): Promise<void> {
    const running = parseTag(`v${this.version().replace(/^v/, "")}`);
    const notices = updateNoticesStore.peek();
    if (!running || !notices || this.builtForHead !== true) return;
    const failed = this.failedUpdate(this.monitor.readResult())?.tag;
    const keep = (t: string) => {
      const parsed = parseTag(t);
      return parsed === null || compareTags(parsed, running) > 0 || t === failed;
    };
    if (notices.attempted.every(keep)) return;
    await updateNoticesStore.update((cur) => ({ ...cur, attempted: cur.attempted.filter(keep) }));
  }

  /**
   * The update record cannot be read (its store refuses saves until a restart) or
   * written (the data folder refuses it): the one state the hold could not see once the
   * file reads again, since a run started now would go unrecorded. Update now and Try
   * again are refused with the same sentence the card shows (autoApplyWaitSentence).
   */
  private recordIoBlock(): AutoApplyBlocked | undefined {
    const unread = updateNoticesStore.refusingSaves();
    if (unread) return { why: "unreadable", file: NOTICES_FILE, error: osError(unread) };
    if (this.unwritable) return { why: "unwritable", file: NOTICES_FILE, error: this.unwritable.error };
    return undefined;
  }

  /** Why the record could not be written, and what found it: a probe of its folder
   *  (cleared by the next probe that passes) or a write (cleared only by one that lands,
   *  so a full disk the probe cannot see is not said fixed at every press). */
  private unwritable: { error: string; by: "probe" | "write" } | null = null;
  /** The record I/O state last said on [updater], so each change is said once. */
  private recordIoSaid: string | null = null;

  /** Whether the record can be written (its folder takes a new file: the store writes one
   *  and renames it over the old), noted and said once per change. */
  private async probeRecord(): Promise<void> {
    try {
      await fs.promises.access(getUserDataPath(), fs.constants.W_OK);
      if (this.unwritable?.by === "probe") this.unwritable = null;
    } catch (err) {
      this.unwritable = { error: osError(err), by: "probe" };
    }
    this.sayRecordIo();
  }

  /** A write to the record failed: no run may start unrecorded, and the next press tries
   *  the write again (a probe cannot see a full disk). */
  private recordWriteFailed(err: unknown): void {
    this.unwritable = { error: osError(err), by: "write" };
    this.sayRecordIo();
  }

  /** A write to the record landed: it can be written. */
  private recordWritten(): void {
    if (!this.unwritable) return;
    this.unwritable = null;
    this.sayRecordIo();
  }

  private sayRecordIo(): void {
    const io = this.recordIoBlock();
    const key = io ? `${io.why} ${io.error}` : null;
    if (key === this.recordIoSaid) return;
    if (io) logUpdateEvent(autoApplyWaitSentence(io));
    else logUpdateEvent(`${NOTICES_FILE} can be read and written again; updates start as usual`);
    this.recordIoSaid = key;
  }

  /**
   * No update record on disk, and a copy of one set aside as corrupt beside it: the
   * record was lost and its "lost" mark never written (the disk was full, say), so this
   * is no fresh install, whatever the empty store says. Held until an update started
   * here records a release, however the file comes back meanwhile (readLocal writes the
   * mark at the first write that lands); said once. A fresh install has neither file,
   * and a record on disk beside an old copy is not held.
   */
  private setAsideOnly = false;

  private async noteSetAsideOnly(): Promise<void> {
    const was = this.setAsideOnly;
    // Set aside by this process: that is the corrupt-record hold ("record"), not this one.
    const lostBefore = !updateNoticesStore.loadedFromCorrupt && !fs.existsSync(path.join(getUserDataPath(), NOTICES_FILE)) && (await setAsideCopies(NOTICES_FILE)).length > 0;
    this.setAsideOnly = !this.recordRewritten && (was || lostBefore);
    if (this.setAsideOnly && !was) logUpdateEvent(autoApplyWaitSentence({ why: "setaside" }));
  }

  /** What this process knows of whether it is a checkout: null until first asked. */
  private knownCheckout: boolean | null = null;

  /** The store was written whole by this process (an update recorded). */
  private recordRewritten = false;

  /** Between an attempt's record and its spawn: not failed, about to run. */
  private launching = false;

  /** Whether the code this process runs finished installing here: on a checkout, the last
   *  finished install and build (build/.built-rev, written by the update script only once
   *  both succeed) is of the commit HEAD names; on a packaged install, the release its
   *  install folder names (VERSION) is the one running. Null when not known (git or the
   *  file could not say). Read by each check. */
  private builtForHead: boolean | null = null;

  private async readBuiltForHead(): Promise<boolean | null> {
    let head: string;
    try {
      head = await this.git(["rev-parse", "HEAD"]);
    } catch (err) {
      // Which commit runs cannot be read: whether its build finished cannot either. The
      // schedule is held for it (autoApplyRefusal). Said once per cause.
      const why = `rev-parse: ${errorMessage(err)}`;
      if (this.builtRecordUnread !== why) logUpdateEvent(`could not read which commit the checkout is on (git rev-parse HEAD): ${scrubCause(errorMessage(err))}; whether its build finished is not known`);
      this.builtRecordUnread = why;
      return null;
    }
    if (!head) return null;
    try {
      const known = fs.readFileSync(path.join(REPO_ROOT, "build", ".built-rev"), "utf8").split("\n")[0].trim() === head;
      this.builtRecordUnread = null;
      return known;
    } catch (err) {
      // No record: no install and build has finished since the update script last removed it.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      // Unreadable says nothing either way: no half-built notice is claimed for it,
      // and the check it is part of stands. Said once per cause.
      const why = (err as NodeJS.ErrnoException).code ?? errorMessage(err);
      if (this.builtRecordUnread !== why) logUpdateEvent(`could not read the record of the last finished build (build/.built-rev): ${scrubCause(errorMessage(err))}; no half-finished update is reported`);
      this.builtRecordUnread = why;
      return null;
    }
  }

  /**
   * A packaged install's answer to readBuiltForHead: the release its install folder holds
   * (VERSION, or package.json's version) is the one this process runs. The release lands
   * in a folder of its own (a release folder the install points at, a new keg), so a
   * running release that its folder names finished installing. A file that cannot be read
   * says nothing either way: said once per cause, and updates go ahead (runsInstalled).
   */
  private readInstalledForRunning(): boolean | null {
    try {
      const { version, file } = readInstalledVersion(REPO_ROOT);
      this.builtRecordUnread = null;
      // When the file was written into this folder: its ctime, which neither tar nor
      // Homebrew can set back, unlike the mtime they copy from the archive.
      this.installedAt = fs.statSync(file).ctimeMs;
      return version.replace(/^v/, "") === this.version().replace(/^v/, "");
    } catch (err) {
      this.installedAt = null;
      const why = (err as NodeJS.ErrnoException).code ?? errorMessage(err);
      if (this.builtRecordUnread !== why) logUpdateEvent(`could not read which release this install folder holds (VERSION): ${scrubCause(errorMessage(err))}; updates go ahead as if it holds the release running`);
      this.builtRecordUnread = why;
      return null;
    }
  }

  /**
   * Whether the code this process runs finished installing here, as the hold reads it. A
   * packaged install whose version file cannot be read fails open: that is no evidence
   * against the install, and the updates go ahead as on any packaged install (said once,
   * readInstalledForRunning). A checkout's unreadable build record holds the schedule.
   */
  private runsInstalled(): boolean {
    return this.builtForHead === true || (this.knownCheckout === false && this.builtForHead === null);
  }

  /** When a packaged install's version file was written into its folder (epoch ms); null
   *  on a checkout or when it could not be read. */
  private installedAt: number | null = null;

  /** Why the build record could not be read at the last check, so it is said once. */
  private builtRecordUnread: string | null = null;

  /** Hide the failed-update notice. The release is still offered, and still not
   *  applied by the schedule. */
  async dismissFailedUpdate(): Promise<UpdateStatus> {
    await updateNoticesStore.update((cur) => (cur.lastAttempt ? { ...cur, lastAttempt: { ...cur.lastAttempt, dismissed: true } } : cur));
    this.broadcast();
    return this.getStatus();
  }

  /** Fetch upstream and recompute how far behind we are. Network-touching. */
  async checkForUpdate(): Promise<UpdateStatus> {
    // One check at a time: a Check pressed while the hourly one runs is that check,
    // and both callers get its answer, so the one the schedule reads is never another's.
    this.checking ??= this.runCheck().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  /** The check under way, which every caller of checkForUpdate shares. */
  private checking: Promise<UpdateStatus> | null = null;

  /**
   * What the checkout says about itself, read without the network: the update record
   * (getStatus reads it synchronously), whether this directory is a checkout, and
   * whether the last finished build is of the commit it runs. Read at boot
   * (recoverApplyRecord) and at the start of every check.
   */
  async readLocal(): Promise<void> {
    // getStatus reads the last attempt synchronously; this read fills the store.
    const notices = await updateNoticesStore.load();
    await this.noteSetAsideOnly();
    // Found corrupt and set aside, in this process or (a missing record beside its corrupt
    // copy) in one before it: said on disk at the first write that lands, so every later
    // write keeps it (the tick's announcement writes the store too) and a restart still
    // holds the schedule. Until it lands, the hold in memory stands, and a write that fails
    // (a full disk) is the record's own state: it holds the schedule and is said, the press
    // tries the write again, and this check goes on, so the release is still offered.
    if (((updateNoticesStore.loadedFromCorrupt && !this.recordRewritten) || this.setAsideOnly) && !notices.recordLost) {
      try {
        await updateNoticesStore.update((cur) => ({ ...cur, recordLost: true }));
        this.recordWritten();
      } catch (err) {
        this.recordWriteFailed(err);
      }
    }
    // Is THIS DIRECTORY a checkout? A Homebrew keg sits inside Homebrew's own repository.
    this.knownCheckout = await this.isCheckout();
    // Whether the record can be read and written: the card says so before anyone presses.
    await this.probeRecord();
    this.builtForHead = this.knownCheckout ? await this.readBuiltForHead() : this.readInstalledForRunning();
    // The track a checkout follows is local as well (the check reads it the same way), so
    // one that then fails at the network still knows it: Update now and Try again run,
    // and the script says why it could not, rather than being refused for want of a track.
    if (this.knownCheckout && !this.status.branch) this.status.branch = await this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
  }

  private async runCheck(): Promise<UpdateStatus> {
    // Don't stomp an in-flight apply.
    if (this.status.phase === "updating") return this.getStatus();
    this.status.phase = "checking";
    this.status.error = null;
    // The one time this check stamps everything it learns with (when it first reads
    // GitHub, or its end when it reads nothing), and the first thing that failed in
    // it, passed to each of its reads as a value.
    const stamp: CheckStamp = { at: null };
    let found: { fields: Partial<UpdateStatus>; error: string | null };
    try {
      // What is local first, before any network step, so a check that fails part-way
      // still knows whether the release it runs finished building.
      await this.readLocal();
      const checkout = this.knownCheckout === true;
      found = checkout
        ? { fields: await this.checkout.check({ fetchReleases: () => this.fetchReleases(stamp), fetchReleaseByTag: (tag) => this.fetchReleaseByTag(stamp, tag) }), error: null }
        : await this.packaged.check(this.version(), () => this.fetchReleases(stamp));
      // A packaged check reports its failures rather than throwing them: one that is not
      // a read of GitHub (already noted) still makes this a check that was not completed.
      if (found.error && !stamp.failure) stamp.failure = { cause: "check", text: found.error };
      // A write that fails here makes this a check that was not completed (the catch below).
      await this.pruneAttempted();
    } catch (err) {
      // Said by noteCheck, once per stretch of checks that cannot be completed, with why.
      found = { fields: {}, error: replyText(errorMessage(err)) };
      stamp.failure ??= { cause: err instanceof TagFetchError ? "fetch" : err instanceof TagListError ? "tags" : "check", text: errorMessage(err) };
    }
    // A tag the last check named as having no release is this check's to name again.
    const { unpublishedTag: _last, ...kept } = this.status;
    this.status = {
      ...kept,
      ...found.fields,
      version: this.version(),
      lastCheckedAt: (stamp.at ??= new Date().toISOString()),
      // Read now, not at the start: an apply can launch while the check
      // awaits, and the phase is then the run's. The result is kept, since a
      // failed or deferred-restart apply leaves this process to pin from it.
      phase: this.phase === "updating" ? "updating" : "idle",
      error: found.error,
    };
    this.noteCheck(stamp);
    this.broadcast();
    return this.getStatus();
  }

  get behind(): number {
    return this.status.behind;
  }

  /** True when a build is installed but this process is still the old code. */
  private isRestartPending(): boolean {
    try {
      return fs.existsSync(this.restartPendingFile());
    } catch {
      return false;
    }
  }

  /**
   * As an update starts: a restart the last one left waiting is remembered in memory, and
   * its marker removed. A marker there afterwards is this run's own. Left behind, it read
   * as this run deferring its restart, and outlived the restart that took both builds.
   */
  private takeOverRestartPending(): void {
    if (!this.isRestartPending()) return;
    this.monitor.restartWaits = true;
    this.removeRestartPending();
  }

  /** When the marker was written, or null for none. */
  private restartPendingSince(): number | null {
    try {
      return fs.statSync(this.restartPendingFile()).mtimeMs;
    } catch {
      return null;
    }
  }
  /** The marker found at boot (recoverApplyRecord). */
  private pendingAtStart: number | null = null;

  /**
   * Once this server has its port: a restart that waited when it started has now been made,
   * by whatever restarted it (a crash, a reboot, an installer run by hand), since a script
   * writes the marker once its build is in place. Not before the port: the server that still
   * holds it may be the old build. A marker written since is a later update's, and stays.
   */
  nowServing(): void {
    if (this.pendingAtStart === null || this.restartPendingSince() !== this.pendingAtStart || !this.removeRestartPending()) return;
    logUpdateEvent(`an update was waiting for a restart, and this start ends the wait: running v${this.version()}`);
    this.broadcast();
  }

  /** Whether the marker is gone. */
  private removeRestartPending(): boolean {
    try {
      fs.rmSync(this.restartPendingFile(), { force: true });
      return true;
    } catch (err) {
      logUpdateEvent(`could not remove the last update's restart-pending marker, so the page may offer a restart that has already been made: ${scrubError(err)}`);
      return false;
    }
  }

  get phase(): UpdateStatus["phase"] {
    return this.status.phase;
  }

  /**
   * Record what this update is installing, as it starts: after the spawn, so an
   * apply refused or failed before it is not announced, and before the script can
   * restart this process. A run that then fails or stalls takes it back
   * (RunMonitor.withdrawNotice).
   *
   * After the restart the live status describes the NEXT pending release, not
   * the one just installed — so a dialog reading it would confidently show the
   * wrong notes. This is the only moment the answer is known.
   *
   * A failure here does not block the update. A box that cannot write a notice
   * must still be able to install, and this is the one place a log-only catch is
   * right: there is no caller left to tell, the operator is mid-update, and the
   * cost is a missing dialog rather than a missing release. Which release the run
   * installs is recordAttempt's, which does block.
   */
  private async captureJustUpdated(targetTag: string | null): Promise<void> {
    try {
      await updateNoticesStore.update((cur) => ({
        ...cur,
        justUpdated: {
          version: targetTag ?? this.status.targetTag ?? "unknown",
          fromVersion: this.status.version ?? null,
          notes: this.status.changelogSections ?? [],
          // The flat list is kept as well: a git checkout's changelog is commit
          // subjects, which have no sections, and a dialog with neither would
          // be a heading over nothing.
          lines: this.status.changelogSections?.length ? [] : (this.status.changelog ?? []),
          intro: this.status.changelogIntro ?? null,
          at: new Date().toISOString(),
        },
      }));
    } catch (err) {
      console.warn("[updater] could not record the update notice:", scrubError(err));
    }
  }

  /**
   * Record, before anything starts, which release this run sets out to install, on
   * every install kind (failedUpdate names a failure by it, and the schedule holds it).
   * A record that cannot be written refuses the run: one that went ahead would
   * leave the previous release recorded, so its failure would be named as that
   * one and the schedule would hold the wrong release and retry this one. Returns
   * what it replaced, for launchRecorded.
   *
   * A scheduled run (`scheduled`, the release the schedule decided on) asks the hold
   * again here, after the last await before its record and launch: what holds it may
   * have arrived during any of them (the announcement, the dirty-tree check, the tag
   * lookup, the probe of the record's folder). It applies only the release it decided
   * on, only while that is still the one on offer, and only while nothing holds it.
   */
  private async recordAttempt(tag: string | null, at: string, scheduled: { tag: string | null } | null): Promise<RecordedRun> {
    await this.probeRecord();
    if (scheduled) {
      const status = this.getStatus();
      const now = status.targetTag ?? null;
      if (status.autoApplyBlocked || tag !== scheduled.tag || now !== tag) {
        const why = status.autoApplyBlocked ? autoApplyWaitSentence(status.autoApplyBlocked) : `the release on offer changed to ${now ?? "none"}`;
        throw new Refused(scrub(`The scheduled update to ${scheduled.tag ?? "the newest commit"} was not applied: ${why}`, 600), 409);
      }
    }
    // A write that failed is tried again (the write is the only test of it); the rest
    // refuse before anything is written.
    const io = this.recordIoBlock();
    if (io && !(io.why === "unwritable" && this.unwritable?.by === "write")) throw new Refused(autoApplyWaitSentence(io), 409);
    // Every run on a checkout records when it started (lastRunAt), so the result in the
    // file is known to be its. A run with a release records that release as well: as the
    // last attempt (named in the notice) and on `attempted` (held from the schedule). A
    // run with none, such as a track switch whose tags could not be read, touches
    // neither: a run that changes nothing must not erase what is known about another.
    // A Try again keeps the record's `from`: the pages are still the build of the release
    // the first attempt started from, whatever this process runs now. What every failure
    // point leaves is the UPDATE FAILURE POINTS table, above the class.
    const failed = this.getStatus().failedUpdate;
    const retrying = tag !== null && failed?.tag === tag;
    // What the pages really are: the build a half-built restart left (whichever release
    // is tried now, this one or a newer one), else what this process runs.
    const pages = failed?.halfInstalled?.pagesFrom ?? this.status.currentTag ?? releaseTagOf(this.version());
    let previous!: RecordedRun; // set by the mutator, which runs before update() resolves
    this.launching = true;
    try {
      await updateNoticesStore.update((cur) => {
        previous = { lastAttempt: cur.lastAttempt, attempted: cur.attempted, lastRunAt: cur.lastRunAt, recordLost: cur.recordLost };
        if (!tag) return { ...cur, lastRunAt: at };
        const same = retrying && cur.lastAttempt?.tag === tag ? cur.lastAttempt : null;
        return {
          ...cur,
          lastRunAt: at,
          // A release recorded: what is tried here is known again from this run on.
          recordLost: false,
          lastAttempt: { tag, at, from: failed?.halfInstalled ? pages : same ? same.from : pages, dismissed: false },
          attempted: [...cur.attempted.filter((t) => t !== tag), tag].slice(-ATTEMPTED_KEPT),
        };
      });
    } catch (err) {
      this.launching = false;
      // Not started: a run that went ahead unrecorded is the one the hold cannot see.
      this.recordWriteFailed(err);
      throw new Refused(autoApplyWaitSentence(this.recordIoBlock() as AutoApplyBlocked), 409);
    }
    this.recordWritten();
    // A release is on record again: a record set aside as corrupt is past. A run that
    // records none (a tagless track switch) leaves the schedule held.
    if (tag) {
      this.recordRewritten = true;
      this.setAsideOnly = false;
    }
    return previous;
  }

  /** A run recorded by recordAttempt that did not start: the record goes back to
   *  what it was, so the last failure keeps its name and its hold. */
  private async launchRecorded(previous: RecordedRun, start: () => UpdateStatus): Promise<UpdateStatus> {
    try {
      return start();
    } catch (err) {
      this.launching = false;
      if (err instanceof SpawnedError) throw err;
      try {
        await updateNoticesStore.update((cur) => ({ ...cur, ...previous }));
      } catch (putBack) {
        throw new Error(`${errorMessage(err)} The record of the last update could not be put back either: ${errorMessage(putBack)}`, { cause: putBack });
      }
      throw err;
    } finally {
      this.launching = false;
    }
  }

  /**
   * Refuse an apply over uncommitted changes in a checkout, after putting back
   * files that differ only in the line ends .gitattributes pins. Asked of the
   * directory (isCheckout), not status.isGitRepo, which is false until a check
   * succeeds: an apply right after boot, after a failed check, or a track switch
   * (which runs none) skipped it. A packaged install has no working tree, and
   * running git there read whatever repository was up the directory tree (on
   * Homebrew, /opt/homebrew's own), so it is not asked.
   */
  private async refuseDirtyTree(before: string): Promise<void> {
    if (!(await this.isCheckout())) return;
    this.reportPinned(await this.restorePinned());
    const dirty = await this.git(["status", "--porcelain"]).catch(() => "");
    if (dirty) throw new Error(`Working tree has uncommitted changes; resolve them before ${before}.`);
  }

  /** Refuse to start an apply while one runs: in the updating phase, or after a
   *  stall verdict while the script it gave up on has still not exited. */
  private refuseWhileApplying(): void {
    if (this.status.phase === "updating") throw new Error("An update is already running.");
    this.monitor.refuseWhileRunning();
  }

  /**
   * Apply an update: validate, then spawn a detached script that pulls, installs,
   * builds, and (on success) kills this process so the service manager restarts
   * it with the new build. Returns immediately; progress arrives via SSE.
   */
  async applyUpdate(opts: { deferRestart?: boolean; scheduled?: { tag: string | null } } = {}): Promise<UpdateStatus> {
    this.refuseWhileApplying();
    const ready = this.ready();
    if (!ready.strategy) throw new Error(ready.reason);

    await this.refuseDirtyTree("updating");

    // Resolve the track rather than assuming one. This was `this.status.branch ?? "main"`,
    // and the fallback is not harmless: launch() RECORDS the track it used, so a
    // box whose track could not be detected — a tarball install with no
    // update-track record and an unreadable VERSION — was moved onto the stable
    // line and stayed there, silently, having been put on beta deliberately.
    if (!this.status.branch) await this.checkForUpdate();
    const branch = this.status.branch;
    if (!branch) {
      // Refusing beats guessing: an unpinned apply on the wrong track is not
      // something the operator can see happening, or easily undo.
      throw new Error(
        "Cannot tell which release track this install follows, so there is nothing safe to update to. " +
          "Pick a track in Settings → Advanced, or re-run the installer with STAGE_TRACK set.",
      );
    }
    const tag = this.status.targetTag ?? null;
    const tagCommit = await this.tagCommitFor(tag);
    // The schedule decided on a status read before the awaits since: recordAttempt asks
    // it again after the last of them. Never a release that failed, so this is the
    // operator's Try again.
    const failed = opts.scheduled ? undefined : this.getStatus().failedUpdate;
    if (tag && failed?.tag === tag) logUpdateEvent(`trying ${tag} again by hand; it failed at ${clockWithDayOf(Date.parse(failed.failedAt))}`);
    const previous = await this.recordAttempt(tag, new Date().toISOString(), opts.scheduled ?? null);
    // Never a step down: only an operator's track switch may install an older release.
    const started = await this.launchRecorded(previous, () => this.launch(branch, false, opts.deferRestart === true && this.canDeferRestart(), tag, tagCommit, null));
    // Queued in the notices store at once, so a take-back the run's result causes lands after it.
    await this.captureJustUpdated(tag);
    return started;
  }

  /**
   * The newest release tag on a track we may not be standing on.
   *
   * Track-switching has to fetch the other branch before it can see its tags.
   * Resolved here rather than in the update script so that both paths order
   * versions through the same tested comparator — a shell `sort` would rank a
   * prerelease above its own release. Null means the track has no tags, and the
   * script, given no release, refuses to follow its tip.
   */
  private async targetTagFor(branch: string): Promise<string | null> {
    try {
      return latestOnTrack(await this.candidateTags(branch), branch)?.tag ?? null;
    } catch (err) {
      // Null pins no release, which a git checkout's update script refuses to
      // follow (scripts/update-gate.ts), but the failure that produced it must
      // not vanish behind what the install does with it.
      logUpdateEvent(
        `could not resolve the newest release on ${branch}, so none is pinned — ${errorMessage(err)}`,
      );
      return null;
    }
  }

  /**
   * The commit GitHub names for the tag a checkout is about to land on, which
   * the update script checks the fetched tag against (`fetch --tags --force`
   * takes whatever the fetch says the tag is). Empty when there is nothing to
   * check: no tag (the script refuses it), a packaged install (it installs
   * from release assets, not a fetched tag), or GitHub could not be read, which
   * goes ahead unchecked and says so, as the published-release hold does.
   */
  private async tagCommitFor(tag: string | null): Promise<string> {
    if (!tag || !(await this.isCheckout())) return "";
    try {
      return await (this.deps.fetchTagCommit ?? fetchTagCommit)(tag);
    } catch (err) {
      logUpdateEvent(`could not read the commit GitHub names for ${tag}; the fetched tag is not checked against it this time — ${scrubError(err)}`);
      return "";
    }
  }

  /**
   * The release tags a track has to choose from.
   *
   * A packaged install has no repository to fetch them from, so the releases API
   * is its source of truth, exactly as in checkForUpdate. Decided by install
   * kind rather than status.isGitRepo, which is false on a checkout that has
   * never run a check (refuseDirtyTree asks the same way).
   */
  private async candidateTags(branch: string): Promise<string[]> {
    // The same predicate checkForUpdate uses, so the check and the pin cannot
    // disagree about what kind of install this is (an install-kind test here
    // called a checkout with a declared kind "packaged" while the check called
    // it git).
    if (!(await this.isCheckout())) {
      return (await this.fetchReleases(null)).map((r) => r.tag);
    }
    // The same hold the check applies, so the pin cannot name a tag the check
    // would not offer.
    return this.checkout.candidateTags(branch);
  }

  /**
   * Switch update tracks (e.g. main ↔ beta) and apply: checks out the target
   * branch (force-pointing it at origin/<branch>), then installs/builds/restarts.
   * Same machinery as applyUpdate but with the checkout step enabled.
   */
  async switchTrack(branch: string): Promise<UpdateStatus> {
    if (!TRACKS.includes(branch)) throw new Error(`Unknown update track: ${branch}`);
    this.refuseWhileApplying();
    const ready = this.ready();
    if (!ready.strategy) throw new Error(ready.reason);

    if (branch === this.status.branch) {
      // Already on this track — just run a normal update so it's not a no-op.
      return this.applyUpdate();
    }
    await this.refuseDirtyTree("switching tracks");

    const tag = await this.targetTagFor(branch);
    // A git checkout refuses a release from before signing began (scripts/update-gate.ts),
    // so a switch to a track whose newest is one would only fail in the script, after
    // this request has answered. Refused here, where the operator reads why.
    const target = tag ? parseTag(tag) : null;
    if (target && compareTags(target, parseTag(FIRST_SIGNED) as ParsedTag) < 0 && (await this.isCheckout())) {
      const why = `no signed release on this track yet: the newest release on ${branch} is ${target.tag}, older than ${FIRST_SIGNED}, the first with a signed manifest, which this install checks every update against. It stays on its current track until ${branch} has a signed release.`;
      logUpdateEvent(scrub(`refused the switch to ${branch}: ${why}`));
      throw new Refused(`Cannot switch to ${branch}: ${why}`, 409);
    }
    // The newest release on the chosen track, worked out here, may be older than
    // the one installed (beta to stable). This run, and only this run, may install
    // it; its signed manifest must still verify (scripts/update-gate.ts).
    const tagCommit = await this.tagCommitFor(tag);
    const previous = await this.recordAttempt(tag, new Date().toISOString(), null);
    return this.launchRecorded(previous, () => this.launch(branch, true, false, tag, tagCommit, tag));
  }

  /**
   * Restart the server process (no git needed). Relies on the service manager
   * (systemd/launchd/NSSM) to relaunch it — the same mechanism the post-update
   * kill depends on. Flags "restarting" so the UI shows the reload step, then
   * exits after the HTTP response has flushed.
   */
  restart(): UpdateStatus {
    // Refuse FIRST. This guard used to sit below the marker removal, so a restart
    // requested while an update was running deleted the pending-restart marker and
    // then threw — no restart happened, but isRestartPending() now answered false,
    // so the UI stopped offering the restart the update was still waiting for. The
    // operator's only remaining route was a shell.
    if (this.status.phase === "updating") throw new Error("An update is already running.");
    // Taking the restart resolves the pending state; clear it before we exit so a
    // relaunch does not come up still claiming an update is waiting.
    this.monitor.restartWaits = false;
    this.removeRestartPending();
    console.log("[updater] manual restart requested — exiting for the service manager to relaunch");
    this.status = { ...this.status, phase: "updating", step: "restarting" };
    this.broadcast();
    // launchd parks KeepAlive respawns, so exit alone leaves a Homebrew (or
    // macOS tarball) box dark; exitForRestart pairs the exit with the detached
    // kickstart that brings it back.
    const relaunch = exitForRestart(600);
    return { ...this.getStatus(), ...(relaunch.failure ? { relaunchFailure: relaunch.failure } : {}) };
  }

  /**
   * The update script asking this server to stop for its restart
   * (POST /api/update/exit-for-update; exit-for-update.ts says who may). An
   * accepted request leaves through exitForRestart, the full way out, after the
   * reply has gone; the caller sends the reply this returns.
   */
  exitForUpdate(req: http.IncomingMessage, lock: { active: boolean; reasons: string[] }): { status: number; body: object } {
    // A script that outlived RESTART_BOUND_MS still asks for its own run: refused as "no
    // update", it would signal the server without the lock being asked.
    const answer = answerExitForUpdate({ req, runInProgress: this.status.phase === "updating" || this.monitor.running(), lock, ticket: this.exitTicket });
    if (!answer.ok) {
      console.warn(`[updater] refused a request to stop the server for an update: ${scrub(answer.reason)}`);
      return { status: answer.status, body: { error: `Not stopping for an update: ${answer.reason}.`, reason: answer.code } };
    }
    logUpdateEvent("the update script asked the server to stop for its restart; leaving through the way out");
    this.status = { ...this.status, phase: "updating", step: "restarting" };
    this.broadcast();
    exitForRestart(600);
    return { status: 200, body: EXIT_ACCEPTED };
  }

  /** Spawn the detached update/switch script and enter the "updating" phase.
   *  `stepDown` is the one older release this run may install: switchTrack's
   *  target, null from every other caller. It is an argument, never state, so
   *  nothing after this launch (a retry, the next scheduled update, a relaunch)
   *  can carry it. */
  private launch(branch: string, checkout: boolean, deferRestart: boolean, tag: string | null, tagCommit: string, stepDown: string | null): UpdateStatus {
    // Again here, after the awaits in applyUpdate and switchTrack: the one place
    // that spawns is the one place that must not spawn twice.
    this.refuseWhileApplying();
    // Asked again after the awaits: the child is detached with stdio ignored,
    // so a script that vanished meanwhile would fail with nothing to report.
    const { strategy, reason } = this.ready();
    if (!strategy) throw new Error(`Cannot update: ${reason}`);

    // Remember which track this box is on, in the data dir so it outlives the
    // release. Without this a packaged install's track is INFERRED from its
    // version, and the inference flips silently: a beta box that takes the
    // stable it is deliberately offered has a hyphen-less VERSION afterwards,
    // reads as "main" from then on, and never sees another beta.
    try {
      fs.writeFileSync(trackRecordFile(), branch);
    } catch (err) {
      // Not fatal to the update itself, but say so: the next check may report
      // the wrong track.
      logUpdateEvent(`could not record the update track: ${String(err)}`);
    }

    this.takeOverRestartPending();
    // Throws when the last result cannot be moved aside: nothing has started.
    const reporting = this.monitor.prepare(tag);
    let child: ReturnType<typeof spawn>;
    try {
      child = this.spawnPlanned(strategy, reporting, branch, checkout, deferRestart, tag, tagCommit, stepDown);
    } catch (err) {
      const lost = this.monitor.abandon();
      if (lost) logUpdateEvent(lost);
      throw err;
    }
    // Spawned: the script runs whatever happens next, so nothing past here may undo
    // the attempt record (launchRecorded puts it back only for a throw before this).
    try {
      child.unref();
      this.monitor.follow(child);
    } catch (err) {
      throw new SpawnedError(`The update started but could not be followed: ${errorMessage(err)}`, { cause: err });
    }

    this.status = { ...this.status, phase: "updating", step: "pull" };
    this.broadcast();
    return this.getStatus();
  }

  /** The strategy's command for this run, spawned. Throws before the spawn or from it. */
  private spawnPlanned(
    strategy: UpdateStrategy,
    reporting: Record<string, string>,
    branch: string,
    checkout: boolean,
    deferRestart: boolean,
    tag: string | null,
    tagCommit: string,
    stepDown: string | null,
  ): ReturnType<typeof spawn> {
    const env = {
      ...process.env,
      ...reporting,
      STAGE_UPDATE_REPO: REPO_ROOT,
      // The commit GitHub names for the pinned tag; the script refuses a fetched
      // tag anywhere else. Empty means unchecked (see tagCommitFor).
      STAGE_UPDATE_TAG_COMMIT: tagCommit,
      // Build everything, then stop short of the kill and leave a marker, so the
      // operator chooses when the displays go dark. update.* and install.* both
      // read it; the branch, tag and checkout keys are the git strategy's.
      STAGE_UPDATE_DEFER_RESTART: deferRestart ? "1" : "",
      STAGE_UPDATE_RESTART_PENDING: this.restartPendingFile(),
      // So `npm`/`node` resolve under a service manager's minimal PATH.
      STAGE_UPDATE_NODE_DIR: path.dirname(process.execPath),
      STAGE_UPDATE_SERVER_PID: String(process.pid),
      // Where the script asks, just before it restarts, whether a service is
      // under way (GET /api/update/may-restart). Loopback: the server listens on
      // every interface, and this never leaves the machine.
      STAGE_UPDATE_SERVER_URL: `http://127.0.0.1:${serverPort()}`,
      // How the script asks this server to stop for its restart (exit-for-update.ts),
      // how long it then waits for the exit before forcing it, and on Windows how long
      // it waits for a new server before starting the task. Only for a script that
      // asks (UpdateStrategy.asksToStop): any other run has no token at all, so the
      // route refuses it. The token is in this environment only: the script unsets it.
      ...(strategy.asksToStop
        ? {
            STAGE_UPDATE_EXIT_TOKEN: this.exitTicket.issue(),
            STAGE_UPDATE_EXIT_WAIT_SEC: String(EXIT_WAIT_SEC),
            STAGE_UPDATE_COMEBACK_WAIT_SEC: String(COMEBACK_WAIT_SEC),
          }
        : {}),
      STAGE_UPDATE_LOG: updateLogPath(),
    };

    logUpdateEvent(
      `${checkout ? "switching to" : "applying update on"} ${branch} — ` +
        `${this.status.currentTag ?? this.status.currentSha ?? "?"} -> ${tag ?? this.status.latestSha ?? "tip"}` +
        ` (${plural(this.status.behind, "commit")})`,
    );
    // The strategy decides what runs; this stays the only place that spawns.
    const plan = strategy.plan({
      track: branch,
      checkout,
      deferRestart,
      version: tag,
      stepDown,
      env: env as Record<string, string>,
    });

    // Record exactly what is about to run. When an update fails on a machine
    // nobody can attach to, this line plus the installer's own output in
    // update.log is the whole diagnosis: which install kind was detected, which
    // strategy that chose, and the literal command it ran.
    logUpdateEvent(
      `install kind=${this.kind} strategy=${strategy.kind} platform=${process.platform} root=${REPO_ROOT}`,
    );
    logUpdateEvent(`spawning (cwd=${plan.cwd ?? REPO_ROOT}): ${plan.command} ${plan.args.join(" ")}`);
    return (this.deps.spawn ?? spawn)(plan.command, plan.args, {
      // The strategy's, when it has one. A packaged install must NOT run from
      // the install root: that directory is what the update replaces, and the
      // script dies the moment it is deleted underneath it.
      cwd: plan.cwd ?? REPO_ROOT,
      ...UPDATE_SCRIPT_SPAWN,
      env: plan.env,
    });
  }

  /**
   * At boot (and before the first apply, whichever is first): a script an
   * earlier run of this server spawned may still be running. A live one is held
   * as if this run had spawned it, so a new update is refused until it exits.
   */
  recoverApplyRecord(): void {
    this.monitor.recoverApplyRecord();
    this.pendingAtStart = this.restartPendingSince();
    // What is local is read at boot too, so the status before the first check already
    // knows the update record and the build record (and says so when it cannot).
    void this.readLocal().catch((err: unknown) => logUpdateEvent(`could not read this install's update and build records at start: ${scrubError(err)}`));
  }

  private broadcast(): void {
    broadcast("update:status", this.getStatus());
  }
}

export const updater = new Updater();

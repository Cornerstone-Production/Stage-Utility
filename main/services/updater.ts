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
// A track with no tags at all (a fork, or a branch that has never released) falls
// back to following the tip, so the updater never becomes a silent no-op.
//
// Degrades gracefully when this isn't a git checkout (isGitRepo:false → the UI
// tells the operator to update from the CLI).

import { execFile, spawn } from "node:child_process";
import { errorMessage } from "./errors.js";
import { replyText } from "./reply-error.js";

import { APP_ROOT } from "./app-root.js";
import { summarizeChangelog } from "./changelog.js";
import { updateNoticesStore } from "./update-notices-store.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import type { UpdateStatus } from "../types/stage.js";
import { getUserDataPath } from "./app-paths.js";
import { serverPort } from "./server-port.js";
import { parseJson } from "./parse-json.js";
import { detectInstallKind } from "./update/install-kind.js";
import { detectTrack } from "./update/detect-track.js";
import { CHANGELOG_CAP, NOTES_CAP, fetchReleaseByTag, fetchReleases, fetchTagCommit, packagedUpdateStatus, type ReleaseInfo } from "./update/release-check.js";
import { releaseCommitFrom } from "./update/release-commit-asset.js";
import { mergeReleaseSections, parseReleaseIntro, parseReleaseSections, type ReleaseSection } from "./update/release-notes.js";
import { fetchTapVersion, homebrewInstallable, tarballInstallable, type TapFetch } from "./update/package-availability.js";
import { FORMULA } from "./update/homebrew-strategy.js";
import { selectStrategy } from "./update/select-strategy.js";
import { ApplyWatchdog, HARD_STALL_MS } from "./update/apply-watchdog.js";
import { pinnedDepsFor, restorePinnedLineEnds, type PinnedDeps, type PinnedResult } from "./update/pinned-line-ends.js";
import { exitForRestart, selfRecovers } from "./update/relaunch.js";

import { broadcast } from "./broadcaster.js";
import { plural } from "./plural.js";
import { latestOnTrack, newerThan, unpublishedTags } from "./release-tags.js";
import { appendUpdateLog, updateLogPath } from "./update-log.js";
import { scrub, scrubCause, scrubError } from "./scrub.js";
import { OutageLog } from "./repeat-log.js";
import { armTimeout, clearedInterval } from "./timers.js";

const execFileAsync = promisify(execFile);

// main/services/updater.ts → repo root is two levels up.
const REPO_ROOT = APP_ROOT;

// Update tracks the operator may switch between in-app (git branches on origin).
// "main" = stable/production, "beta" = pre-release test track.
const TRACKS = ["main", "beta"];

/**
 * The running version.
 *
 * A checkout carries package.json; a packaged install ships a VERSION file
 * instead, because the artifact contains no manifest. Without the second source a
 * packaged server reports 0.0.0 — which the UI shows, and which makes every
 * release look older than the one before it.
 */
export function pkgVersion(): string {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
    if (v) return v;
  } catch {
    // no manifest — packaged install
  }
  try {
    const v = fs.readFileSync(path.join(REPO_ROOT, "VERSION"), "utf8").trim();
    if (v) return v;
  } catch {
    // neither — fall through
  }
  return "0.0.0";
}

/** Seams for tests: a fake git and a canned releases response let a test drive
 *  the REAL checkForUpdate path as a packaged install, on a machine that is a
 *  checkout. The app itself constructs the singleton below with no deps. */
interface UpdaterDeps {
  git?: (args: string[], timeoutMs?: number) => Promise<string>;
  fetchReleases?: typeof fetchReleases;
  /** The Homebrew tap's HTTP read. Tests only. */
  fetchTap?: TapFetch;
  /** The commit GitHub names for a tag. Tests only. */
  fetchTagCommit?: (tag: string) => Promise<string>;
  /** One release by its tag, for the commit it pins. Tests only. */
  fetchReleaseByTag?: (tag: string) => Promise<ReleaseInfo | null>;
  version?: () => string;
  /** Replaced in tests so the real polling path can run without launching an
   *  installer. Production always uses node's spawn. */
  spawn?: typeof spawn;
  /** Shortened in tests; production waits the full STALL_TIMEOUT_MS. */
  stallMs?: number;
  /** Shortened in tests; production stops a silent script at HARD_STALL_MS. */
  hardStallMs?: number;
  /** When this machine booted, epoch ms. Tests only; production asks the OS. */
  bootAt?: () => number;
  /** How long a stalled script's process group has to go after SIGTERM before
   *  it is sent SIGKILL. Tests only; production uses STOP_GRACE_MS. */
  stopGraceMs?: number;
  /** The raw git and file reads update/pinned-line-ends.ts needs. Tests only;
   *  production uses the checkout at the app root. */
  pinned?: PinnedDeps;
  /** Which way a stalled script is stopped (taskkill on win32, a process-group
   *  signal elsewhere), and the execFile taskkill runs through. Tests only. */
  platform?: NodeJS.Platform;
  execFile?: typeof execFile;
}

/** A stalled script's process group gets this long to exit after SIGTERM (git
 *  removes its lock files on TERM) before it is sent SIGKILL. */
const STOP_GRACE_MS = 5_000;

/** The detached update script this process spawned, until it exits. */
interface ApplyChild {
  pid: number;
  exited: boolean;
  /** Recorded by an earlier run of the server: no exit event will come, so
   *  whether it lives is asked of the OS each time. */
  adopted?: boolean;
}

/** Two boot times further apart than this are two boots: a recorded script
 *  cannot have survived a reboot, whatever now holds its pid. */
const SAME_BOOT_MS = 2 * 60 * 1000;

/** The machine's boot time, epoch ms. */
const osBootAt = (): number => Date.now() - os.uptime() * 1000;

export class Updater {
  constructor(private readonly deps: UpdaterDeps = {}) {}

  // pkgVersion() directly, NOT this.version(): field initializers run before
  // parameter properties are assigned, so reading `this.deps` here crashes.
  // Harmless to skip the seam — this initial value is never observed, because
  // getStatus() overwrites `version` on every read.
  private status: UpdateStatus = {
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

  // While an apply runs, poll the progress/result files the detached script
  // writes so we can broadcast sub-phase progress (the server stays alive through
  // pull/install/build and is only killed at the very end).
  private liveLogOffset = 0;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private applyStartedAt = 0;
  /** Bounds an apply that dies without reporting — the UI must always be
   *  able to leave the "updating" phase. */
  private readonly watchdog = new ApplyWatchdog();
  /** The script the last apply spawned, held until it exits. A stall verdict
   *  drops the phase to idle, but a script that has not exited can still resume
   *  and restart the server, so a new apply is refused until it is gone. */
  private applyChild: ApplyChild | null = null;
  /** The finishedAt of the result the stall mark wrote, so the poller does not
   *  read its own mark as the script's verdict. */
  private stallMark: string | null = null;
  /** The step the run was at when it was marked stalled. */
  private lastStep: UpdateStatus["step"] = null;
  /** The hard ceiling's stop went out for this run. */
  private stopSent = false;
  /** Why the stop did not take, while the script it could not stop lives:
   *  the refusal of a new update says it, with the way out. */
  private stopFailure: string | null = null;
  /** The Homebrew tap read's failures, logged once per stretch. */
  private readonly tapOutage = new OutageLog();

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
      this.logEvent(`checked out ${r.restored.join(", ")} again: only its line ends differed from git, which .gitattributes pins`);
    }
    for (const f of r.failed) {
      this.logEvent(`could not check ${f.file || "the modified files"} for line ends .gitattributes pins: ${f.error}`);
    }
  }

  /** Log an update lifecycle event to stdout (captured live in the /log buffer)
   *  and to the persisted update.log (survives the post-update restart). */
  private logEvent(msg: string): void {
    console.log(`[updater] ${msg}`);
    appendUpdateLog(`[updater] ${msg}`);
  }

  /** Written by the update script when it applied a build but deliberately did
   *  NOT restart. Its presence is what makes "restart pending" survive polling. */
  private restartPendingFile(): string {
    return path.join(getUserDataPath(), "update-restart-pending");
  }

  private resultFile(): string {
    return path.join(getUserDataPath(), "update-result.json");
  }

  private progressFile(): string {
    return path.join(getUserDataPath(), "update-progress.json");
  }

  /** Read the detached updater's current step (written by scripts/update.*). */
  private readProgressStep(): UpdateStatus["step"] {
    try {
      const r = JSON.parse(fs.readFileSync(this.progressFile(), "utf8")) as { step?: string };
      const s = r.step;
      if (s === "pull" || s === "install" || s === "build" || s === "restarting") return s;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * The track a packaged install follows, plus where that answer came from.
   *
   * A packaged install has no branch to read, so this is derived from the
   * install: the formula name for Homebrew, the version for a tarball. The sha
   * and commit date are cleared with it — on a packaged install they described
   * whichever repository happened to be up the tree, which was worse than
   * showing nothing.
   */
  /** Where the updater records the track it last launched an update on. In the
   *  data dir because that outlives every release — the point of the record. */
  private trackRecordFile(): string {
    return path.join(getUserDataPath(), "update-track");
  }

  private recordedTrack(): string | null {
    try {
      return fs.readFileSync(this.trackRecordFile(), "utf8").trim() || null;
    } catch {
      return null; // never written — older install, or a fresh one
    }
  }

  private packagedTrack(): Pick<UpdateStatus, "branch" | "trackSource" | "currentSha" | "currentDate"> {
    const kind = detectInstallKind(process.env, REPO_ROOT, fs.existsSync);
    const { track, source } = detectTrack({
      kind,
      appRoot: REPO_ROOT,
      version: this.version(),
      gitBranch: null,
      recorded: this.recordedTrack(),
    });
    return { branch: track, trackSource: source, currentSha: null, currentDate: null };
  }

  /**
   * Is THIS DIRECTORY a checkout — not merely inside somebody's? The single
   * predicate for "packaged or not", shared by the check and the track-switch
   * pin so the two can never disagree about what kind of install this is.
   */
  private async isCheckout(): Promise<boolean> {
    const top = await this.git(["rev-parse", "--show-toplevel"]).catch(() => "");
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

  private fetchReleases(): Promise<ReleaseInfo[]> {
    return (this.deps.fetchReleases ?? fetchReleases)();
  }

  /** Tags whose hold has been logged, so an hourly check says it once. */
  private heldLogged = new Set<string>();
  private publishedReadFailed = false;

  /**
   * The tags a checkout may choose from: those whose GitHub release is
   * published. The release workflow tags first and publishes the release (notes
   * and signed assets) last, so a tag can exist for ~15 minutes with neither.
   * Fails open: when the releases cannot be read nothing is held, and the
   * failure is logged. `releases` is returned so the caller reuses the one
   * request for the notes.
   */
  private async publishedTags(
    tags: string[],
    branch: string,
  ): Promise<{ tags: string[]; releases: ReleaseInfo[] | null }> {
    let releases: ReleaseInfo[];
    try {
      releases = await this.fetchReleases();
    } catch (err) {
      if (!this.publishedReadFailed) {
        this.logEvent(
          `could not read the published releases; choosing among all tags — ${errorMessage(err)}`,
        );
      }
      this.publishedReadFailed = true;
      return { tags, releases: null };
    }
    this.publishedReadFailed = false;
    const held = unpublishedTags(tags, branch, releases.map((r) => r.tag));
    for (const h of held) {
      if (this.heldLogged.has(h.tag)) continue;
      this.heldLogged.add(h.tag);
      this.logEvent(`${h.tag} is tagged but its release is not published yet; waiting for it`);
    }
    const heldSet = new Set(held.map((h) => h.tag));
    const kept = tags.filter((t) => !heldSet.has(t));
    // Holding every tag on the track would leave no target, and no target means
    // following the branch tip, unpinned: worse than the held tag. Take the tags
    // as they are then, and say so.
    if (held.length > 0 && latestOnTrack(kept, branch) === null) {
      this.logEvent(`no published release on ${branch} is in this checkout's tags; not holding ${held[0].tag}`);
      return { tags, releases };
    }
    return { tags: kept, releases };
  }

  /** Read the detached updater's last result file (written by scripts/update.*). */
  private readResult(): UpdateStatus["lastResult"] {
    try {
      const raw = fs.readFileSync(this.resultFile(), "utf8");
      const r = JSON.parse(raw) as { ok?: boolean; finishedAt?: string; log?: string };
      if (typeof r.ok !== "boolean") return null;
      return { ok: r.ok, finishedAt: r.finishedAt ?? "", log: r.log ?? null };
    } catch {
      return null;
    }
  }

  /**
   * Whether in-app updates are possible here, and why not when they are not.
   *
   * Asks the strategy layer rather than assuming a checkout: a Homebrew or
   * tarball install updates fine and is not a git repo. The UI used to gate on
   * isGitRepo, so the moment that became correct for packaged installs those
   * installs were told to update from the command line — with a working updater
   * sitting right behind the message.
   */
  private updatability(): { canUpdate: boolean; updateBlockedReason: string | null } {
    const kind = detectInstallKind(process.env, REPO_ROOT, fs.existsSync);
    const strategy = selectStrategy(kind, process.platform);
    if (!strategy) {
      return {
        canUpdate: false,
        updateBlockedReason:
          `Could not tell how this copy was installed (detected "${kind}"), so there is no ` +
          "safe way to update it in place. Update from the command line on the server.",
      };
    }
    const ok = strategy.canApply();
    return ok.ok
      ? { canUpdate: true, updateBlockedReason: null }
      : { canUpdate: false, updateBlockedReason: ok.reason };
  }

  /** Cached status (no network). Refreshes the local bits (sha, result file). */
  getStatus(): UpdateStatus {
    return {
      ...this.status,
      ...this.updatability(),
      // Reported alongside the version because the UI has to warn BEFORE an
      // action that exits, not after — by then the server is gone and there is
      // nothing left to deliver a message with.
      selfRecovers: selfRecovers(),
      version: this.version(),
      step: this.status.phase === "updating" ? this.status.step : null,
      restartPending: this.isRestartPending(),
      lastResult: this.readResult(),
    };
  }

  /** Fetch upstream and recompute how far behind we are. Network-touching. */
  async checkForUpdate(): Promise<UpdateStatus> {
    // Don't stomp an in-flight apply.
    if (this.status.phase === "updating") return this.getStatus();
    this.status.phase = "checking";
    this.status.error = null;
    try {
      // Is THIS DIRECTORY a checkout — not merely inside somebody's?
      //
      // `git rev-parse` walks UP the tree, and a Homebrew keg lives inside
      // /opt/homebrew, which is a git repository (that is how brew updates
      // itself). --is-inside-work-tree therefore answered "true" on every
      // Homebrew install, and the branch, sha, commit date and "behind" count
      // all described HOMEBREW. A box running beta reported main, with one of
      // Homebrew's commits as its sha.
      //
      // Worse than the wrong label: applyUpdate gates on this and then runs
      // `git status --porcelain`, so a dirty Homebrew checkout refused in-app
      // updates with an error about a working tree the operator cannot see.
      //
      // Comparing the toplevel to the app root answers the question actually
      // being asked. A checkout matches; a keg inside Homebrew's repo does not.
      if (!(await this.isCheckout())) return await this.checkPackaged();

      const branch = await this.git(["rev-parse", "--abbrev-ref", "HEAD"]);
      // --tags so a box that has never seen them gets the full set; --force so a
      // retagged release (rare, but it happens) doesn't wedge the fetch.
      await this.git(["fetch", "--quiet", "--tags", "--force", "origin", branch], 90_000);

      const currentSha = await this.git(["rev-parse", "--short", "HEAD"]);
      const currentDate = await this.git(["show", "-s", "--format=%cI", "HEAD"]);
      const upstream = `origin/${branch}`;

      // Only tags actually reachable from this track. A tag cut on main is not a
      // candidate for a beta box until it lands in beta's history.
      const allTags = (
        await this.git(["tag", "--list", "v[0-9]*", "--merged", upstream]).catch(() => "")
      )
        .split("\n")
        .map((t) => t.trim())
        .filter(Boolean);
      // One request per check serves both the hold and the notes below. A track
      // with no tags at all needs neither.
      const { tags, releases } =
        allTags.length > 0 ? await this.publishedTags(allTags, branch) : { tags: allTags, releases: null };

      const target = latestOnTrack(tags, branch);
      const tagBased = target !== null;

      // The newest tag at or behind HEAD — what this box is actually running.
      const currentTag = tagBased
        ? (await this.git(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "HEAD"]).catch(
            () => "",
          )) || null
        : null;

      // No tags on this track (a fork, or a branch that has never released) →
      // follow the tip, exactly as before, rather than reporting "up to date"
      // forever.
      const targetRef = target ? target.tag : upstream;
      const latestSha = await this.git(["rev-parse", "--short", targetRef]);
      const latestDate = await this.git(["show", "-s", "--format=%cI", targetRef]);
      const behindStr = await this.git(["rev-list", "--count", `HEAD..${targetRef}`]).catch(() => "0");
      const behind = Number.parseInt(behindStr, 10) || 0;

      const releasesBehind = tagBased ? newerThan(tags, branch, currentTag).length : 0;

      // Merged but not yet released: non-zero while a release build runs, and
      // stays non-zero when one fails — the signal that a track is stalled rather
      // than quiet.
      //
      // Curated the same way the changelog is, because a `ci:` or `docs:` commit
      // deliberately produces no release. Counting raw commits would leave a box
      // permanently reporting work as "waiting to be released" when nothing is
      // ever coming, which is exactly the false alarm this line exists to avoid.
      const unreleasedCommits = tagBased
        ? summarizeChangelog(
            (await this.git(["log", "--no-merges", "--format=%s", `${targetRef}..${upstream}`]).catch(() => "")).split("\n"),
          ).length
        : 0;
      // Curated, not raw: see changelog.ts for why the release workflow's own
      // version bump and the merge commits are not news.
      // Two different counts, and the difference matters. `behind` is the literal
      // git distance. `behindUserFacing` is how much of it an operator would notice.
      //
      // The release workflow pushes its own `chore(release): vX.Y.Z` commit AFTER
      // the merge that triggered it, so every merge leaves exactly one of these
      // trailing behind a box that has already updated. Reporting that as "1 update
      // available" trains people to ignore the banner, which is the opposite of what
      // it is for.
      // Scoped to the target, not the tip: commits still awaiting release are not
      // news to an operator, because Update will not bring them.
      const pending =
        behind > 0
          ? summarizeChangelog((await this.git(["log", "--no-merges", "--format=%s", `HEAD..${targetRef}`])).split("\n"))
          : [];
      const behindUserFacing = pending.length;
      const changelog = pending.slice(0, CHANGELOG_CAP);

      // The same changes, GROUPED — what the "Updated to vX" dialog renders.
      //
      // A checkout has history, so the flat list above is commit subjects and
      // carries no sections. A packaged install has none, so it parses the
      // release notes and gets Breaking/New/Fixed. The two installs therefore
      // showed DIFFERENT dialogs for the same release: 1.12.0 arrived on a
      // checkout as eight bare `fix(scope): subject` lines under no headings.
      // That is the same parity gap release-check.ts already closed in the other
      // direction for the update panel, and it closes the same way — the notes
      // are the only place the grouping exists, so a checkout reads them too.
      //
      // A failure here costs the grouping, not the update. The flat list above
      // still stands and the dialog still says what changed, which is exactly
      // what the notice store's `lines` fallback is for — so this logs and
      // carries on rather than failing a check that otherwise succeeded.
      // Conditional requests make a repeat free against the quota; see
      // release-check.ts.
      let changelogSections: ReleaseSection[] = [];
      let changelogIntro: string | null = null;
      // `releases` is null when the read failed, which was logged above and
      // costs the grouping only.
      if (tagBased && behindUserFacing > 0 && releases) {
        try {
          const byTag = new Map(releases.map((r) => [r.tag, r]));
          // Same anchor question as the version calculation: everything newer
          // than what is installed, or just the target when this box is on no
          // tag at all.
          const newer = currentTag ? newerThan(tags, branch, currentTag) : target ? [target] : [];
          changelogSections = mergeReleaseSections(
            newer
              .map((t) => parseReleaseSections(byTag.get(t.tag)?.body ?? null, NOTES_CAP))
              .filter((sections) => sections.length > 0),
            NOTES_CAP,
          );
          // The NEWEST release's prose only — three releases at once would
          // otherwise stack three intros.
          changelogIntro = parseReleaseIntro(byTag.get(newer[0]?.tag ?? "")?.body ?? null);
        } catch (err) {
          console.warn(
            "[updater] could not read release notes; the update dialog falls back to commit subjects:",
            scrubCause(errorMessage(err)),
          );
        }
      }

      this.status = {
        ...this.status,
        isGitRepo: true,
        branch,
        trackSource: "git" as const,
        version: this.version(),
        currentSha,
        currentDate,
        behind,
        behindUserFacing,
        currentTag,
        targetTag: target?.tag ?? null,
        releasesBehind,
        unreleasedCommits,
        tagBased,
        latestSha,
        latestDate,
        changelog,
        changelogSections,
        changelogIntro,
        lastCheckedAt: new Date().toISOString(),
        phase: "idle",
        error: null,
      };
    } catch (err) {
      console.warn(`[updater] the update check failed: ${scrubCause(errorMessage(err))}`);
      this.status = {
        ...this.status,
        phase: "idle",
        lastCheckedAt: new Date().toISOString(),
        error: replyText(errorMessage(err)),
      };
    }
    this.broadcast();
    return this.getStatus();
  }

  /**
   * The packaged half of a check: no repository to fetch, so the track comes
   * from the install itself and what is newest comes from the releases API —
   * the same source install.sh resolves against.
   *
   * Without the release check this set the track and stopped: `behind` stayed 0
   * forever, so the UI said "Up to date" with the Update button disabled and the
   * scheduled auto-apply never fired, on every install that was not a checkout.
   * The strategies could apply an update; nothing ever detected one.
   */
  /**
   * Whether THIS box can install a given release right now.
   *
   * A release is published before its per-platform archives finish uploading
   * and before the Homebrew tap is regenerated. Offering one inside that window
   * produces an installer that 404s, or a `brew upgrade` that does nothing and
   * restarts the displays for it. The predicate lets the check report the gap
   * instead of pretending the box is current.
   */
  private async installableHere(track: string): Promise<(r: ReleaseInfo) => boolean> {
    const kind = detectInstallKind(process.env, REPO_ROOT, fs.existsSync);
    if (kind === "homebrew") {
      const formula = track === "beta" ? FORMULA.beta : FORMULA.main;
      // Null when the tap cannot be read — homebrewInstallable then allows
      // everything, so an unreachable tap never invents a "still building".
      const tap = await fetchTapVersion(formula, this.deps.fetchTap);
      this.reportTap(tap.failure);
      return (r) => homebrewInstallable(r, tap.version);
    }
    if (kind === "tarball") {
      return (r) => tarballInstallable(r, process.platform, process.arch);
    }
    return () => true;
  }

  /** Say when the tap cannot be read, once per stretch of failures (with a
   *  reminder if it goes on), and when it reads again. */
  private reportTap(failure: string | null): void {
    const now = Date.now();
    if (failure) {
      const d = this.tapOutage.fail("tap", failure, now);
      if (d.log) this.logEvent(`could not read the Homebrew tap's formula version (${scrub(failure)}); no release is held back for it${d.note}`);
    } else {
      const d = this.tapOutage.ok("tap", now);
      if (d.log) this.logEvent(`reads the Homebrew tap's formula version again${d.note}`);
    }
  }

  private async checkPackaged(): Promise<UpdateStatus> {
    // Derived from the install itself — the formula for Homebrew, the version
    // for a tarball. Never defaulted: a confidently wrong track is the bug this
    // replaces.
    const packaged = this.packagedTrack();

    let availability: Partial<UpdateStatus> = {};
    let error: string | null = null;
    if (packaged.branch) {
      try {
        availability = packagedUpdateStatus(
          await this.fetchReleases(),
          packaged.branch,
          this.version(),
          await this.installableHere(packaged.branch),
        );
      } catch (err) {
        // Same contract as a failed `git fetch` on the git path: report it, keep
        // the last known numbers, stay idle.
        console.warn(`[updater] the release check failed: ${scrubCause(errorMessage(err))}`);
        error = replyText(errorMessage(err));
      }
    } else {
      error =
        "Could not tell which update track this install follows, so there is " +
        "nothing to compare against. Reinstall with the documented installer.";
    }

    this.status = {
      ...this.status,
      isGitRepo: false,
      ...packaged,
      ...availability,
      version: this.version(),
      phase: "idle",
      lastCheckedAt: new Date().toISOString(),
      error,
    };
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

  get phase(): UpdateStatus["phase"] {
    return this.status.phase;
  }

  /**
   * Apply an update: validate, then spawn a detached script that pulls, installs,
   * builds, and (on success) kills this process so the service manager restarts
   * it with the new build. Returns immediately; progress arrives via SSE.
   */
  /**
   * Record what this update is about to install, BEFORE it runs.
   *
   * After the restart the live status describes the NEXT pending release, not
   * the one just installed — so a dialog reading it would confidently show the
   * wrong notes. This is the only moment the answer is known.
   *
   * A failure here does not block the update. A box that cannot write a notice
   * must still be able to install, and this is the one place a log-only catch is
   * right: there is no caller left to tell, the operator is mid-update, and the
   * cost is a missing dialog rather than a missing release.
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

  /** Refuse to start an apply while one runs: in the updating phase, or after a
   *  stall verdict while the script it gave up on has still not exited. */
  private refuseWhileApplying(): void {
    if (this.status.phase === "updating") throw new Error("An update is already running.");
    const child = this.applyChild;
    if (child && this.applyChildAlive()) {
      this.logEvent(`refused a new update: the earlier update script (pid ${child.pid}) has not exited yet`);
      if (this.stopFailure) throw new Error(this.stopFailure);
      throw new Error("An earlier update is still running; wait for it to finish, then try again.");
    }
  }

  async applyUpdate(opts: { deferRestart?: boolean } = {}): Promise<UpdateStatus> {
    this.refuseWhileApplying();
    // Can this install update at all? Asked of the strategy layer, not of
    // isGitRepo: a Homebrew or tarball install is not a checkout and updates
    // through its own strategy. Refusing on isGitRepo blocked exactly those.
    const { canUpdate, updateBlockedReason } = this.updatability();
    if (!canUpdate) throw new Error(updateBlockedReason ?? "In-app updates are not available for this install.");

    // The dirty-tree check is a GIT concern. A packaged install has no working
    // tree, and running git here read whatever repository happened to be up the
    // directory tree — on Homebrew, /opt/homebrew's own.
    if (this.status.isGitRepo) {
      this.reportPinned(await this.restorePinned());
      const dirty = await this.git(["status", "--porcelain"]).catch(() => "");
      if (dirty) throw new Error("Working tree has uncommitted changes; resolve them before updating.");
    }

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
    await this.captureJustUpdated(tag);
    return this.launch(branch, false, opts.deferRestart === true, tag, tagCommit);
  }

  /**
   * The newest release tag on a track we may not be standing on.
   *
   * Track-switching has to fetch the other branch before it can see its tags.
   * Resolved here rather than in the update script so that both paths order
   * versions through the same tested comparator — a shell `sort` would rank a
   * prerelease above its own release. Null means the track has no tags and the
   * script should follow its tip.
   */
  private async targetTagFor(branch: string): Promise<string | null> {
    try {
      return latestOnTrack(await this.candidateTags(branch), branch)?.tag ?? null;
    } catch (err) {
      // Null is a real answer ("no pin — resolve the newest at apply time"),
      // but the failure that produced it must not vanish: unpinned, the
      // installer lands on whatever is newest when IT runs, which may not be
      // what the operator was shown.
      this.logEvent(
        `could not resolve the newest release on ${branch}; applying unpinned — ${errorMessage(err)}`,
      );
      return null;
    }
  }

  /**
   * The commit the tag a checkout is about to land on must be at, which the update
   * script checks the fetched tag against (`fetch --tags --force` takes whatever the
   * fetch says the tag is).
   *
   * The release pins it: the workflow attaches a release-commit asset naming the
   * commit it tagged (release-commit-asset.ts), and a published release cannot be
   * changed, so a tag moved on GitHub afterwards no longer matches. A release with
   * no such asset (every one before it existed) or one that cannot be read falls
   * back to the tag's ref, which catches an origin that is not GitHub but moves with
   * a tag moved there, and says so. An asset that names no single commit refuses the
   * update: the workflow attaches exactly one.
   *
   * Empty when there is nothing to check: no tag (the track follows its tip), a
   * packaged install (it installs from release assets, not a fetched tag), or GitHub
   * could not be read at all, which goes ahead unchecked and says so, as the
   * published-release hold does.
   */
  private async tagCommitFor(tag: string | null): Promise<string> {
    if (!tag || !(await this.isCheckout())) return "";
    let release: ReleaseInfo | null;
    let why: string;
    try {
      release = await (this.deps.fetchReleaseByTag ?? fetchReleaseByTag)(tag);
      why = release ? "its release has no release-commit asset" : "GitHub has no release for it";
    } catch (err) {
      release = null;
      why = `its release could not be read — ${scrubError(err)}`;
    }
    if (release) {
      let pinned: string | null;
      try {
        pinned = releaseCommitFrom(release.assets);
      } catch (err) {
        const refusal = `Cannot update to ${tag}: ${errorMessage(err)}, so the commit it was released from is not known.`;
        this.logEvent(`refusing ${tag}: ${errorMessage(err)}`);
        throw new Error(refusal, { cause: err });
      }
      if (pinned) return pinned;
    }
    this.logEvent(`could not pin the commit for ${tag}: ${why}; checking the fetched tag against GitHub's tag ref instead, which moves with the tag`);
    try {
      return await (this.deps.fetchTagCommit ?? fetchTagCommit)(tag);
    } catch (err) {
      this.logEvent(`could not read the commit GitHub names for ${tag}; the fetched tag is not checked against it this time — ${scrubError(err)}`);
      return "";
    }
  }

  /**
   * The release tags a track has to choose from.
   *
   * A packaged install has no repository to fetch them from, so the releases API
   * is its source of truth, exactly as in checkForUpdate. Decided by install
   * kind rather than status.isGitRepo, which is false on a checkout that has
   * never run a check.
   */
  private async candidateTags(branch: string): Promise<string[]> {
    // The same predicate checkForUpdate uses, so the check and the pin cannot
    // disagree about what kind of install this is (an install-kind test here
    // called a checkout with a declared kind "packaged" while the check called
    // it git).
    if (!(await this.isCheckout())) {
      return (await this.fetchReleases()).map((r) => r.tag);
    }
    await this.git(["fetch", "--quiet", "--tags", "--force", "origin", branch], 90_000);
    const tags = (await this.git(["tag", "--list", "v[0-9]*", "--merged", `origin/${branch}`]))
      .split("\n")
      .map((t) => t.trim())
      .filter(Boolean);
    // The same hold the check applies, so the pin cannot name a tag the check
    // would not offer.
    return (await this.publishedTags(tags, branch)).tags;
  }

  /**
   * Switch update tracks (e.g. main ↔ beta) and apply: checks out the target
   * branch (force-pointing it at origin/<branch>), then installs/builds/restarts.
   * Same machinery as applyUpdate but with the checkout step enabled.
   */
  async switchTrack(branch: string): Promise<UpdateStatus> {
    if (!TRACKS.includes(branch)) throw new Error(`Unknown update track: ${branch}`);
    this.refuseWhileApplying();
    const { canUpdate, updateBlockedReason } = this.updatability();
    if (!canUpdate) throw new Error(updateBlockedReason ?? "Switching tracks is not available for this install.");

    if (branch === this.status.branch) {
      // Already on this track — just run a normal update so it's not a no-op.
      return this.applyUpdate();
    }
    // Git-only, for the same reason as applyUpdate.
    if (this.status.isGitRepo) {
      this.reportPinned(await this.restorePinned());
      const dirty = await this.git(["status", "--porcelain"]).catch(() => "");
      if (dirty) throw new Error("Working tree has uncommitted changes; resolve them before switching tracks.");
    }

    const tag = await this.targetTagFor(branch);
    return this.launch(branch, true, false, tag, await this.tagCommitFor(tag));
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
    try {
      fs.rmSync(this.restartPendingFile(), { force: true });
    } catch {
      /* best-effort */
    }
    console.log("[updater] manual restart requested — exiting for the service manager to relaunch");
    this.status = { ...this.status, phase: "updating", step: "restarting" };
    this.broadcast();
    // launchd parks KeepAlive respawns, so exit alone leaves a Homebrew (or
    // macOS tarball) box dark; exitForRestart pairs the exit with the detached
    // kickstart that brings it back.
    const relaunch = exitForRestart(600);
    return { ...this.getStatus(), ...(relaunch.failure ? { relaunchFailure: relaunch.failure } : {}) };
  }

  /** Spawn the detached update/switch script and enter the "updating" phase. */
  private launch(branch: string, checkout: boolean, deferRestart: boolean, tag: string | null, tagCommit = ""): UpdateStatus {
    // Again here, after the awaits in applyUpdate and switchTrack: the one place
    // that spawns is the one place that must not spawn twice.
    this.refuseWhileApplying();
    // How this copy was installed decides how it updates. A git checkout pulls
    // and builds; a packaged install re-runs its own installer; a Homebrew
    // install asks brew. Refusing here rather than spawning is the point: the
    // child is detached with stdio ignored, so anything that fails after the
    // spawn fails silently, writes nothing to the progress or result file, and
    // leaves the UI on "Downloading update..." with no way to learn it is over.
    const kind = detectInstallKind(process.env, REPO_ROOT, fs.existsSync);
    const strategy = selectStrategy(kind, process.platform);
    if (!strategy) {
      throw new Error(
        `Cannot update: this install was not recognised (detected "${kind}"). ` +
          "Reinstall with the documented installer, or use brew upgrade.",
      );
    }
    const ready = strategy.canApply();
    if (!ready.ok) throw new Error(`Cannot update: ${ready.reason}`);

    // Remember which track this box is on, in the data dir so it outlives the
    // release. Without this a packaged install's track is INFERRED from its
    // version, and the inference flips silently: a beta box that takes the
    // stable it is deliberately offered has a hyphen-less VERSION afterwards,
    // reads as "main" from then on, and never sees another beta.
    try {
      fs.writeFileSync(this.trackRecordFile(), branch);
    } catch (err) {
      // Not fatal to the update itself, but say so: the next check may report
      // the wrong track.
      this.logEvent(`could not record the update track: ${String(err)}`);
    }

    // Clear stale progress/result so the poller only reacts to this run.
    this.applyStartedAt = Date.now();
    this.watchdog.begin(this.applyStartedAt);
    this.stallMark = null;
    this.lastStep = null;
    this.stopSent = false;
    try {
      fs.writeFileSync(this.progressFile(), JSON.stringify({ step: "pull", at: new Date().toISOString() }));
    } catch {
      /* best-effort */
    }
    try {
      fs.rmSync(this.resultFile(), { force: true });
    } catch {
      /* best-effort */
    }

    const env = {
      ...process.env,
      STAGE_UPDATE_REPO: REPO_ROOT,
      STAGE_UPDATE_BRANCH: branch,
      // The verified release to land on. Empty means the track has no tags, and
      // the script follows the branch tip instead.
      STAGE_UPDATE_TAG: tag ?? "",
      // The commit GitHub names for that tag; the script refuses a fetched tag
      // anywhere else. Empty means unchecked (see tagCommitFor).
      STAGE_UPDATE_TAG_COMMIT: tagCommit,
      // When set, the script checks out the branch (force-points it at origin)
      // before building — used for switching tracks, not a same-branch update.
      STAGE_UPDATE_CHECKOUT: checkout ? "1" : "",
      // auto-install: build everything, then stop short of the kill and leave a
      // marker, so the operator chooses when the displays go dark.
      STAGE_UPDATE_DEFER_RESTART: deferRestart ? "1" : "",
      STAGE_UPDATE_RESTART_PENDING: this.restartPendingFile(),
      // So `npm`/`node` resolve under a service manager's minimal PATH.
      STAGE_UPDATE_NODE_DIR: path.dirname(process.execPath),
      STAGE_UPDATE_SERVER_PID: String(process.pid),
      // Where the script asks, just before it restarts, whether a service is
      // under way (GET /api/update/may-restart). Loopback: the server listens on
      // every interface, and this never leaves the machine.
      STAGE_UPDATE_SERVER_URL: `http://127.0.0.1:${serverPort()}`,
      STAGE_UPDATE_RESULT: this.resultFile(),
      STAGE_UPDATE_PROGRESS: this.progressFile(),
      STAGE_UPDATE_LOG: updateLogPath(),
      // Where the script writes its live output. Tailed below so /log narrates the
      // update as it happens, instead of only summarising once it is over.
      STAGE_UPDATE_LIVE_LOG: this.liveLogFile(),
    };
    try {
      fs.writeFileSync(this.liveLogFile(), ""); // start each run from empty
    } catch {
      /* best effort */
    }
    this.liveLogOffset = 0;

    this.logEvent(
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
      env: env as Record<string, string>,
    });

    // Record exactly what is about to run. When an update fails on a machine
    // nobody can attach to, this line plus the installer's own output in
    // update.log is the whole diagnosis: which install kind was detected, which
    // strategy that chose, and the literal command it ran.
    this.logEvent(
      `install kind=${kind} strategy=${strategy.kind} platform=${process.platform} root=${REPO_ROOT}`,
    );
    this.logEvent(`spawning (cwd=${plan.cwd ?? REPO_ROOT}): ${plan.command} ${plan.args.join(" ")}`);
    const child = (this.deps.spawn ?? spawn)(plan.command, plan.args, {
      // The strategy's, when it has one. A packaged install must NOT run from
      // the install root: that directory is what the update replaces, and the
      // script dies the moment it is deleted underneath it.
      cwd: plan.cwd ?? REPO_ROOT,
      detached: true,
      stdio: "ignore",
      env: plan.env,
      ...(process.platform === "win32" ? { windowsHide: true } : {}),
    });
    child.unref();
    this.trackApplyChild(child);

    this.status = { ...this.status, phase: "updating", step: "pull" };
    this.startProgressPolling();
    this.broadcast();
    return this.getStatus();
  }

  /**
   * While an apply runs, watch the script's progress/result files (~1s) and
   * broadcast sub-phase changes:
   *   - progress file advances pull → install → build → (restarting) → broadcast.
   *   - a result file newer than applyStartedAt with ok=false means the build
   *     failed and the server was NOT killed: return to idle + surface the error.
   *   - ok=true means success is imminent (the script sleeps briefly, then kills
   *     us); flag "restarting" so the UI shows the final step before the socket
   *     drops and the service manager relaunches with the new build.
   */
  private liveLogFile(): string {
    return path.join(getUserDataPath(), "update-live.log");
  }

  /**
   * Surface new lines from the running script's log.
   *
   * The script narrates itself — the commit range and subjects it pulled, how many
   * files changed, whether the reinstall and rebuild are needed or skipped, and
   * npm/vite's own output. All of that used to sit in a temp file until the run
   * finished, so the only thing visible while an update ran was "step: install".
   *
   * Only the script's own `[update]` narration is forwarded; npm and vite's raw
   * output stays in update.log rather than flooding /log with progress bars.
   */
  private drainLiveLog(): boolean {
    let text: string;
    try {
      text = fs.readFileSync(this.liveLogFile(), "utf8");
    } catch {
      return false; // not created yet
    }
    if (text.length <= this.liveLogOffset) return false;
    const fresh = text.slice(this.liveLogOffset);
    this.liveLogOffset = text.length;
    for (const raw of fresh.split("\n")) {
      const line = raw.trimEnd();
      if (!line.startsWith("[update]")) continue;
      this.logEvent(line.replace(/^\[update\]\s?/, ""));
    }
    return true;
  }

  private startProgressPolling(): void {
    if (this.progressTimer) clearInterval(this.progressTimer);
    this.progressTimer = setInterval(() => {
      // Past a stall mark the phase is idle, but the script is watched for as
      // long as it lives: it may finish after all, or reach the hard ceiling.
      const markedStalled = this.status.phase !== "updating";
      if (markedStalled && !this.applyChildAlive()) {
        this.stopProgressPolling();
        return;
      }
      const result = this.readResult();
      if (result && Date.parse(result.finishedAt || "") >= this.applyStartedAt && result.finishedAt !== this.stallMark) {
        this.drainLiveLog();
        if (markedStalled) this.logEvent(`the update marked stalled finished after all (${result.ok ? "ok" : "failed"})`);
        if (result.ok) {
          if (this.isRestartPending()) {
            // Deferred apply: the new build is installed and NOTHING is going
            // to kill this process. Waiting for a death that never comes left
            // the phase stuck on "updating" — which restart() refuses to act
            // during, so the operator could not even take the restart the
            // update was waiting for.
            this.logEvent("build applied — restart deferred until the operator takes it");
            this.status = { ...this.status, phase: "idle", step: null };
            this.stopProgressPolling();
            this.broadcast();
          } else if (this.status.step !== "restarting") {
            this.logEvent("build succeeded — restarting into the new version");
            this.status = { ...this.status, phase: "updating", step: "restarting" };
            this.broadcast();
          }
        } else {
          // Failed apply — server lives on. Drop back to idle and show why.
          this.logEvent(`update FAILED — server left running on the current version${result.log ? ` (see update.log)` : ""}`);
          this.status = { ...this.status, phase: "idle", step: null };
          this.stopProgressPolling();
          this.broadcast();
        }
        return;
      }
      const grew = this.drainLiveLog();
      const step = this.readProgressStep();
      // Against the step it was marked stalled at: the mark clears status.step.
      const advanced = step !== null && step !== (markedStalled ? this.lastStep : this.status.step);
      if (advanced) {
        this.logEvent(`step: ${step}`);
        this.status = { ...this.status, step };
        this.broadcast();
      }
      if (grew || advanced) {
        this.watchdog.progress(Date.now());
        if (markedStalled) {
          // Quiet, not dead: a slow npm ci on a Pi prints nothing until it is done.
          this.logEvent("the update marked stalled is writing again; following it");
          this.stallMark = null;
          this.status = { ...this.status, phase: "updating", step: step ?? this.lastStep };
          this.broadcast();
        }
        return;
      }
      // Silent past the hard ceiling: stop it. Not at the stall mark, because a
      // healthy install can be quiet that long, and stopping one mid-install
      // leaves the checkout half-installed. What makes a late finish safe is
      // the script asking the server before it restarts (see update.sh).
      if (!this.stopSent && this.watchdog.stalled(Date.now(), this.deps.hardStallMs ?? HARD_STALL_MS)) {
        this.stopSent = true;
        const ceiling = plural(Math.round((this.deps.hardStallMs ?? HARD_STALL_MS) / 60_000), "minute");
        this.logEvent(`the update has written nothing for ${ceiling}, the hard ceiling; stopping it`);
        this.stopApplyChild();
        if (!this.applyChildAlive()) this.stopProgressPolling();
        return;
      }
      // Nothing has been written for a long time. A script cannot report a
      // failure it did not survive — a killed process, a power cut mid-apply,
      // or (observed on a real box) a working directory deleted underneath it,
      // after which every remaining command failed. Without this the page sits
      // on "Downloading update…" forever, and a reload still finds a phase
      // claiming an update is running that ended long ago. A mark, not a kill.
      if (!markedStalled && this.watchdog.stalled(Date.now(), this.deps.stallMs)) {
        const silence = this.watchdog.silentFor(Date.now());
        const step = this.status.step ?? "pull";
        this.lastStep = this.status.step;
        const watching = this.applyChildAlive();
        this.logEvent(
          `update STALLED at step ${step} — nothing written for ${silence}` +
            (watching
              ? `; still watching it, and it is stopped after ${plural(Math.round((this.deps.hardStallMs ?? HARD_STALL_MS) / 60_000), "minute")} of silence`
              : "; giving up (see update.log)"),
        );
        this.writeMark(
          `The update stopped responding at the ${step} step — nothing was written for ${silence}. The server is still running the current version; see update.log.`,
        );
        this.status = { ...this.status, phase: "idle", step: null };
        if (!watching) this.stopProgressPolling();
        this.broadcast();
      }
    }, 1000);
    // Don't keep the event loop alive solely for this timer.
    this.progressTimer.unref?.();
  }

  /** Report the server's own verdict on a run (a stall, a stop that did not
   *  take) through the same result file the scripts use, so it survives a
   *  reload instead of living only in this process. Marked, so the poller does
   *  not read it as the script's. */
  private writeMark(log: string): void {
    const finishedAt = new Date().toISOString();
    this.stallMark = finishedAt;
    try {
      fs.writeFileSync(this.resultFile(), JSON.stringify({ ok: false, finishedAt, log }));
    } catch (err) {
      // Not fatal: the phase still drops back to idle in this process. Say so,
      // because the operator's page will then disagree after a reload.
      this.logEvent(`could not record the update's state: ${String(err)}`);
    }
  }

  /** Is the script the last apply spawned still running? */
  private applyChildAlive(): boolean {
    this.recoverApplyRecord();
    const child = this.applyChild;
    if (child === null || child.exited) return false;
    if (child.adopted && !pidAlive(child.pid)) {
      child.exited = true;
      this.logEvent(`the update script from before this server started (pid ${child.pid}) has exited; updates may start again`);
      this.clearApplyRecord();
      return false;
    }
    return true;
  }

  private applyRecordFile(): string {
    return path.join(getUserDataPath(), "update-script.json");
  }

  private recordChecked = false;

  /**
   * At boot (and before the first apply, whichever is first): a script an
   * earlier run of this server spawned may still be running, and this run has
   * no handle on it. A live one is held as if this run had spawned it, so a new
   * update is refused until it exits; a dead one's record is cleared.
   */
  recoverApplyRecord(): void {
    if (this.recordChecked) return;
    this.recordChecked = true;
    let rec: { pid?: unknown; bootAt?: unknown };
    try {
      rec = parseJson(fs.readFileSync(this.applyRecordFile(), "utf8"), "update-script.json") as typeof rec;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logEvent(`could not read the record of the last update script (${scrubError(err)}); clearing it`);
        this.clearApplyRecord();
      }
      return;
    }
    const pid = rec.pid;
    if (!Number.isInteger(pid) || (pid as number) <= 1 || typeof rec.bootAt !== "number") {
      this.logEvent("the record of the last update script is not one this build can read; clearing it");
      this.clearApplyRecord();
      return;
    }
    const sameBoot = Math.abs((this.deps.bootAt ?? osBootAt)() - rec.bootAt) <= SAME_BOOT_MS;
    if (!sameBoot || !pidAlive(pid as number)) {
      this.logEvent(`cleared the record of an earlier update script (pid ${pid}): it is no longer running`);
      this.clearApplyRecord();
      return;
    }
    this.applyChild = { pid: pid as number, exited: false, adopted: true };
    this.logEvent(`an update script from before this server started (pid ${pid}) is still running; new updates are refused until it exits`);
    this.watchAdopted();
  }

  /**
   * Watch an adopted script as this run's own is watched past a stall mark:
   * followed if it writes, and stopped at the hard ceiling. Its silence is
   * counted from its last write, not from this boot, so a restart does not
   * reset the ceiling. What it wrote before this run, and its old verdict, are
   * not news. The pid was checked against this boot at adoption and is asked
   * of the OS every tick, so a reused pid has at most a tick to be mistaken
   * for it.
   */
  private watchAdopted(): void {
    const now = Date.now();
    this.applyStartedAt = now;
    this.stallMark = null;
    this.stopSent = false;
    this.lastStep = this.readProgressStep();
    let lastWrite = 0;
    for (const file of [this.liveLogFile(), this.progressFile()]) {
      try {
        lastWrite = Math.max(lastWrite, fs.statSync(file).mtimeMs);
      } catch {
        /* not written yet */
      }
    }
    this.watchdog.begin(lastWrite > 0 ? Math.min(lastWrite, now) : now);
    try {
      this.liveLogOffset = fs.readFileSync(this.liveLogFile(), "utf8").length;
    } catch {
      this.liveLogOffset = 0;
    }
    this.startProgressPolling();
  }

  private writeApplyRecord(pid: number): void {
    try {
      fs.writeFileSync(this.applyRecordFile(), JSON.stringify({ pid, bootAt: (this.deps.bootAt ?? osBootAt)() }));
    } catch (err) {
      this.logEvent(`could not record the update script's pid (${scrubError(err)}); a restart before it exits will not know it is running`);
    }
  }

  private clearApplyRecord(): void {
    try {
      fs.rmSync(this.applyRecordFile(), { force: true });
    } catch (err) {
      this.logEvent(`could not clear the record of the last update script (${scrubError(err)})`);
    }
  }

  /** Hold the spawned script until it exits. A spawn that failed has no pid
   *  and nothing to wait for. */
  private trackApplyChild(child: ReturnType<typeof spawn>): void {
    const pid = child.pid;
    if (!Number.isInteger(pid) || (pid as number) <= 1) {
      this.applyChild = null;
      return;
    }
    const held: ApplyChild = { pid: pid as number, exited: false };
    this.applyChild = held;
    this.stopFailure = null;
    this.recordChecked = true; // this run's own script supersedes any record
    this.writeApplyRecord(held.pid);
    const gone = () => {
      if (held.exited) return;
      held.exited = true;
      if (this.applyChild === held) this.clearApplyRecord();
    };
    child.once?.("exit", gone);
    child.once?.("error", gone);
  }

  /**
   * Stop a stalled script and everything it started.
   *
   * The script is spawned detached, so it leads its own process group (on
   * POSIX), and signalling the group reaches git, npm and the build under it.
   * SIGTERM first, so git can remove its lock files; SIGKILL for whatever is
   * left after the grace period. Windows has no process group: taskkill /T
   * walks the tree.
   */
  private stopApplyChild(): void {
    const child = this.applyChild;
    if (!child || child.exited) {
      this.logEvent("no update script is left to stop");
      return;
    }
    const pid = child.pid;
    if ((this.deps.platform ?? process.platform) === "win32") {
      this.logEvent(`stopping the update script (pid ${pid}) and everything it started`);
      (this.deps.execFile ?? execFile)("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
        if (err) this.stopFailed(pid, "taskkill", err);
      });
      return;
    }
    if (!this.signalApplyGroup(pid, "SIGTERM")) return;
    this.logEvent(`stopping the update script (pid ${pid}) and everything it started`);
    const graceMs = this.deps.stopGraceMs ?? STOP_GRACE_MS;
    armTimeout(() => {
      // The group, not the leader: a child that outlived its script still holds
      // the tree. A group id is not reused while any member lives.
      if (this.signalApplyGroup(pid, "SIGKILL")) {
        this.logEvent(`the update script (pid ${pid}) was still running ${graceMs / 1000} s after SIGTERM; sent SIGKILL`);
      }
    }, graceMs).unref?.();
  }

  /** Signal the script's process group. False when there is nothing left to
   *  signal, or the signal could not be sent (said on the log). */
  private signalApplyGroup(pid: number, signal: NodeJS.Signals): boolean {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
      this.stopFailed(pid, signal, err);
      return false;
    }
  }

  /**
   * A stop that did not take. The script still counts as running, so new
   * updates stay refused; say so on the log, in the update's result (what the
   * panel shows), and in the refusal, each with the way out: end the process by
   * hand (docs/ops/updates-and-logs.md), after which updates start again.
   */
  private stopFailed(pid: number, how: string, err: unknown): void {
    const why = `Could not stop the update script (pid ${pid}, ${how}): ${scrubError(err)}`;
    this.stopFailure =
      `${why}. New updates are refused until it exits. End process ${pid} by hand ` +
      `(Task Manager, or kill on Linux and macOS), and updates start again.`;
    this.logEvent(`could not stop the update script (pid ${pid}, ${how}): ${scrubError(err)}; new updates are refused until it exits`);
    this.writeMark(this.stopFailure);
    this.broadcast();
  }

  private stopProgressPolling(): void {
    this.watchdog.end();
    this.progressTimer = clearedInterval(this.progressTimer);
  }

  private broadcast(): void {
    broadcast("update:status", this.getStatus());
  }
}

export const updater = new Updater();

/** Is there a process with this pid? EPERM means there is, owned by someone else. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

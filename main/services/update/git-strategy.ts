// Every slow step runs while the server is serving. The kill comes last.

import * as fs from "node:fs";
import * as path from "node:path";

import type { UpdateStatus } from "../../types/stage.js";
import { summarizeChangelog } from "../changelog.js";
import { errorMessage } from "../errors.js";
import { compareTags, latestOnTrack, newerThan, parseTag, releaseTagOf, unpublishedTags } from "../release-tags.js";
import { scrub, scrubCause } from "../scrub.js";
import { logUpdateEvent } from "../update-log.js";
import type { InstallKind } from "./install-kind.js";
import { CHANGELOG_CAP, NOTES_CAP, type ReleaseInfo } from "./release-check.js";
import { mergeReleaseSections, parseReleaseIntro, parseReleaseSections, type ReleaseSection } from "./release-notes.js";
import type { ApplyOptions, SpawnPlan, UpdateStrategy } from "./strategy.js";

/** The fetch of a track's tags failed: what the check knows about the release tags is the last check's. */
export class TagFetchError extends Error {}

/** Listing a track's tags failed: the same, read from the checkout rather than fetched. */
export class TagListError extends Error {}

export class GitStrategy implements UpdateStrategy {
  readonly kind: InstallKind = "git";
  readonly asksToStop = true;
  readonly canDeferRestart = true;

  constructor(
    private readonly appRoot: string,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly exists: (p: string) => boolean = fs.existsSync,
  ) {}

  private script(): string {
    const name = this.platform === "win32" ? "update.ps1" : "update.sh";
    return path.join(this.appRoot, "scripts", name);
  }

  canApply(): { ok: true } | { ok: false; reason: string } {
    if (!this.exists(this.script())) {
      return { ok: false, reason: `No update script at ${this.script()}.` };
    }
    if (!this.exists(path.join(this.appRoot, ".git"))) {
      return { ok: false, reason: "This is not a git checkout." };
    }
    return { ok: true };
  }

  plan(o: ApplyOptions): SpawnPlan {
    // Never a tag this server inherited: unset means "follow the tip".
    const { STAGE_UPDATE_TAG: _inherited, ...inherited } = o.env;
    const env = {
      ...inherited,
      STAGE_UPDATE_BRANCH: o.track,
      // Switching tracks: check out the branch, force-pointed at origin, first.
      STAGE_UPDATE_CHECKOUT: o.checkout ? "1" : "",
      // The release a track switch may step down to, and nothing on any other run,
      // whatever this server inherited (scripts/update-gate.ts reads it).
      STAGE_UPDATE_STEP_DOWN: o.checkout && o.stepDown ? o.stepDown : "",
      // A rollback past the version rules is for a person at a shell, never a run
      // the server starts: a service unit that set it would carry it into every update.
      STAGE_UPDATE_ALLOW_UNSIGNED: "",
      // The release to land on. Without one the script refuses to follow the tip.
      ...(o.version ? { STAGE_UPDATE_TAG: o.version } : {}),
    };
    if (this.platform === "win32") {
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", this.script()],
        env,
      };
    }
    return { command: "bash", args: [this.script()], env };
  }
}

interface CheckoutIo {
  git(args: string[], timeoutMs?: number): Promise<string>;
  fetchReleases(): Promise<ReleaseInfo[]>;
  /** One release by its tag; null when GitHub has none. */
  fetchReleaseByTag(tag: string): Promise<ReleaseInfo | null>;
  /** The version this process started with (app-version.ts pkgVersion). */
  running(): string;
  /** The release the last update this server started set out to install, or null. */
  attempted(): string | null;
}

/**
 * The check on a checkout: what it runs and what its track offers. Chosen by
 * whether this directory is a checkout, not by install kind, so it lives apart
 * from GitStrategy: a declared tarball inside a checkout checks this way.
 *
 * Tags, not the branch tip: the release workflow tests and builds before it
 * tags, and the tip may still be in CI. A track with no tags has nothing to install:
 * the update script refuses its tip unless run by hand with the override.
 */
export class CheckoutCheck {
  /** Tags whose hold has been logged, so an hourly check says it once. */
  private readonly heldLogged = new Set<string>();
  private publishedReadFailed = false;
  /** The release this checkout was last logged as newer than, so an hourly check says it once. */
  private aheadLogged: string | null = null;
  /** The tags the releases list named at its last successful read. */
  private published = new Set<string>();
  /** Tags a lookup by tag found a release for: published, whatever the page shows. */
  private readonly foundByTag = new Set<string>();

  constructor(private readonly io: CheckoutIo) {}

  /** The status fields a check sets on a checkout. Throws when git fails. */
  /** `reads` are this check's own reads of GitHub, when the caller notes their
   *  failures per check (Updater); the constructor's otherwise. */
  async check(reads: Pick<CheckoutIo, "fetchReleases" | "fetchReleaseByTag"> = this.io): Promise<Partial<UpdateStatus>> {
    const { git } = this.io;
    const branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
    const upstream = `origin/${branch}`;
    const allTags = await this.trackTags(branch);
    const tagBased = latestOnTrack(allTags, branch) !== null;
    // One request serves both the hold and the notes; a track with no tags needs neither.
    const releases = tagBased ? await this.confirmPublished(reads) : null;
    // The newest tag at or behind HEAD.
    const headTag = tagBased
      ? (await git(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "HEAD"]).catch(() => "")) || null
      : null;
    // What this box runs: HEAD, unless an update moved HEAD to another release and
    // failed before the restart (update.sh moves first, then installs and builds).
    // Then it is the release this process started on, and everything below is
    // counted from there, so the release that failed is still offered.
    const runningTag = releaseTagOf(this.io.running());
    const moved = headTag !== null && runningTag !== null && runningTag !== headTag && allTags.includes(runningTag);
    const currentRef = moved ? runningTag : "HEAD";
    const currentTag = moved ? runningTag : headTag;
    const currentSha = await git(["rev-parse", "--short", currentRef]);
    const currentDate = await git(["show", "-s", "--format=%cI", currentRef]);

    // Only a tag the releases list has confirmed is offered: a tag exists before its
    // release is published, and a release run that cannot sign publishes none. While
    // the list cannot be read, the tags it confirmed last time stand, so nothing new
    // is offered and nothing offered is taken back. What runs is never new.
    //
    // One more is offered: the tag HEAD names when it is the release the last update
    // this server started set out to install, so a failed run's release keeps its Try
    // again through an outage or after a restart. That is what lets HEAD sit on a tag
    // the list does not name, not proof the tag is published: a hand `git pull` or a
    // hand run with STAGE_UPDATE_ALLOW_UNSIGNED moves HEAD too, and is not offered.
    // What protects the install is the update itself: scripts/update-gate.ts and
    // scripts/verify-release.ts refuse a release without a verified signed manifest
    // on every apply. The schedule never applies it either (Updater.autoApplyRefusal).
    const unpublishedTag = releases ? await this.confirmNewest(reads, allTags, branch, currentTag) : null;
    const attempted = this.io.attempted();
    const tags = allTags.filter((t) => this.published.has(t) || this.foundByTag.has(t) || t === currentTag || (t === headTag && t === attempted));
    const target = tagBased ? latestOnTrack(tags, branch) : null;
    const targetRef = target ? target.tag : tagBased ? currentRef : upstream;
    const latestSha = await git(["rev-parse", "--short", targetRef]);
    const latestDate = await git(["show", "-s", "--format=%cI", targetRef]);
    const behind = Number.parseInt(await git(["rev-list", "--count", `${currentRef}..${targetRef}`]).catch(() => "0"), 10) || 0;
    // Every tag between what runs and the target: one the page does not show, older
    // than a release that is confirmed, is a step the update takes all the same.
    const releasesBehind = target ? newerThan(allTags, branch, currentTag).filter((t) => compareTags(t, target) <= 0).length : 0;
    // Commits on top of the newest release, none of them released yet: a clone built
    // past it. Not a failure, and nothing to install until the next release.
    const aheadOfRelease =
      target !== null && behind === 0 && currentTag === target.tag &&
      (Number.parseInt(await git(["rev-list", "--count", `${targetRef}..${currentRef}`]).catch(() => "0"), 10) || 0) > 0;
    if (aheadOfRelease && this.aheadLogged !== target.tag) {
      logUpdateEvent(scrub(`this install is newer than ${target.tag}, the latest release on ${branch}; it will update at the next one`));
    }
    this.aheadLogged = aheadOfRelease ? (target?.tag ?? null) : null;

    // Merged but not released: non-zero while a release builds, and stays so when
    // one fails. Curated like the changelog, since a `ci:` or `docs:` commit never
    // produces a release and would otherwise read as one waiting forever.
    const unreleasedCommits = tagBased
      ? summarizeChangelog(
          (await git(["log", "--no-merges", "--format=%s", `${targetRef}..${upstream}`]).catch(() => "")).split("\n"),
        ).length
      : 0;
    // `behind` is the git distance; `behindUserFacing` is what an operator would
    // notice (the release workflow's own version bump is not news). Scoped to the
    // target: commits awaiting release are not what Update brings.
    const pending =
      behind > 0 ? summarizeChangelog((await git(["log", "--no-merges", "--format=%s", `${currentRef}..${targetRef}`])).split("\n")) : [];

    // The grouping the "Updated to" dialog renders exists only in the release
    // notes, so a checkout reads them too. A failure costs the grouping, not the
    // check: the flat list above still stands.
    let changelogSections: ReleaseSection[] = [];
    let changelogIntro: string | null = null;
    if (tagBased && pending.length > 0 && releases) {
      try {
        const byTag = new Map(releases.map((r) => [r.tag, r]));
        const newer = currentTag ? newerThan(tags, branch, currentTag) : target ? [target] : [];
        changelogSections = mergeReleaseSections(
          newer
            .map((t) => parseReleaseSections(byTag.get(t.tag)?.body ?? null, NOTES_CAP))
            .filter((sections) => sections.length > 0),
          NOTES_CAP,
        );
        // The newest release's prose only; three releases would stack three intros.
        changelogIntro = parseReleaseIntro(byTag.get(newer[0]?.tag ?? "")?.body ?? null);
      } catch (err) {
        console.warn(
          `[updater] could not read release notes; the update dialog falls back to commit subjects: ${scrubCause(errorMessage(err))}`,
        );
      }
    }

    return {
      isGitRepo: true,
      branch,
      trackSource: "git",
      currentSha,
      currentDate,
      behind,
      behindUserFacing: pending.length,
      currentTag,
      targetTag: target?.tag ?? null,
      releasesBehind,
      unreleasedCommits,
      tagBased,
      aheadOfRelease,
      ...(unpublishedTag ? { unpublishedTag } : {}),
      latestSha,
      latestDate,
      changelog: pending.slice(0, CHANGELOG_CAP),
      changelogSections,
      changelogIntro,
    };
  }

  /**
   * Read the releases list and remember which tags it names as published (a newer
   * tag it does not name is confirmNewest's). Null when it cannot be read:
   * `published` then keeps what the last read confirmed (in memory, so a restart
   * during an outage starts with nothing confirmed). Saying that it cannot be read
   * is the Updater's, once per outage.
   */
  private async confirmPublished(reads: Pick<CheckoutIo, "fetchReleases">): Promise<ReleaseInfo[] | null> {
    let releases: ReleaseInfo[];
    try {
      releases = await reads.fetchReleases();
    } catch {
      return null;
    }
    this.published = new Set(releases.map((r) => r.tag));
    return releases;
  }

  /**
   * The newest tag on the track, when it is newer than what runs and the list's
   * page does not name it (the page holds the thirty newest releases, which on a
   * side track can all be another track's): looked up by its tag, one request per
   * check for that tag alone. Found, it is confirmed; not found, it is returned,
   * for the panel to name, and said once on [updater]. A lookup that fails is the
   * Updater's to say (checkIncomplete), and leaves it neither.
   */
  private async confirmNewest(reads: Pick<CheckoutIo, "fetchReleaseByTag">, tags: string[], branch: string, currentTag: string | null): Promise<string | null> {
    const newest = latestOnTrack(tags, branch);
    const running = currentTag ? parseTag(currentTag) : null;
    if (!newest || (running && compareTags(newest, running) <= 0)) return null;
    if (this.published.has(newest.tag) || this.foundByTag.has(newest.tag)) return null;
    let found: ReleaseInfo | null;
    try {
      found = await reads.fetchReleaseByTag(newest.tag);
    } catch {
      return null;
    }
    if (found) {
      this.foundByTag.add(newest.tag);
      return null;
    }
    this.sayHeld(newest.tag);
    return newest.tag;
  }

  /** A tag held back for want of its release, said once per tag. */
  private sayHeld(tag: string): void {
    if (this.heldLogged.has(tag)) return;
    this.heldLogged.add(tag);
    logUpdateEvent(`${tag} is tagged but its release is not published yet; waiting for it`);
  }

  /** The tags on a track newer than its newest published release, each said once on [updater]. */
  private holdUnpublished(tags: string[], branch: string, releases: ReleaseInfo[]): ReturnType<typeof unpublishedTags> {
    const held = unpublishedTags(tags, branch, releases.map((r) => r.tag));
    for (const h of held) this.sayHeld(h.tag);
    return held;
  }

  /** The published release tags on a track, for pinning a track switch. */
  async candidateTags(branch: string): Promise<string[]> {
    return (await this.publishedTags(await this.trackTags(branch), branch)).tags;
  }

  /**
   * The tags reachable from a track's upstream, after fetching it. --tags so a
   * box that has never seen them gets the full set; --force so a retagged
   * release does not wedge the fetch. A tag cut on main is not a beta candidate
   * until it lands in beta's history. A listing that fails throws: read as "no
   * tags" it followed the branch tip and counted as a complete check.
   */
  private async trackTags(branch: string): Promise<string[]> {
    await this.io.git(["fetch", "--quiet", "--tags", "--force", "origin", branch], 90_000).catch((err: unknown) => {
      throw new TagFetchError(errorMessage(err), { cause: err });
    });
    const list = await this.io.git(["tag", "--list", "v[0-9]*", "--merged", `origin/${branch}`]).catch((err: unknown) => {
      throw new TagListError(errorMessage(err), { cause: err });
    });
    return list
      .split("\n")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  /**
   * The tags a track switch chooses among: those whose GitHub release is published.
   * The workflow tags first and publishes the release (notes and signed assets)
   * about 15 minutes later. Fails open: when the releases cannot be read nothing is
   * held, and that is logged once per stretch. A switch is the operator's own
   * choice, and its release's signed manifest is still checked before anything
   * moves. The check does not fail open (confirmPublished).
   */
  private async publishedTags(
    tags: string[],
    branch: string,
  ): Promise<{ tags: string[]; releases: ReleaseInfo[] | null }> {
    let releases: ReleaseInfo[];
    try {
      releases = await this.io.fetchReleases();
    } catch (err) {
      if (!this.publishedReadFailed) {
        logUpdateEvent(`could not read the published releases; choosing among all tags — ${errorMessage(err)}`);
      }
      this.publishedReadFailed = true;
      return { tags, releases: null };
    }
    this.publishedReadFailed = false;
    const held = this.holdUnpublished(tags, branch, releases);
    const heldSet = new Set(held.map((h) => h.tag));
    const kept = tags.filter((t) => !heldSet.has(t));
    // Holding every tag would leave no target, and no target means the branch
    // tip, unpinned: worse than the held tag. Take the tags as they are, and say so.
    if (held.length > 0 && latestOnTrack(kept, branch) === null) {
      logUpdateEvent(`no published release on ${branch} is in this checkout's tags; not holding ${held[0].tag}`);
      return { tags, releases };
    }
    return { tags: kept, releases };
  }
}

// update-gate.ts — may a git install move to this release, and must its signature be checked?
//
//   node --no-warnings scripts/update-gate.ts <branch> [<tag>]     (run in the checkout, before it moves)
//
// The tag comes last because it may be empty, and Windows PowerShell drops an
// empty argument to a native command.
//
// scripts/update.sh and scripts/update.ps1 ask this after the fetch and before the
// checkout, and act on the exit status:
//
//   0  go ahead once the release's signed manifest verifies (the script checks it)
//   3  go ahead unverified: the line printed says why that is allowed
//   1  refuse: the line printed says why, and nothing is changed
//
// Anything else is a failure of this script, which the update scripts also refuse.
// The installed version is read from HEAD:package.json, the tree the box runs now,
// never from the fetched tags. Versions are ordered by main/services/release-tags.ts,
// the comparator the server picks its targets with.
//
// The rules:
//
// - A tag older than FIRST_SIGNED, the first release that publishes a signed
//   release-commit.txt, is a rollback to code nothing can verify. Refused, unless
//   STAGE_UPDATE_ALLOW_UNSIGNED=1 is set by hand for a deliberate rollback.
// - A tag older than the installed version is refused, unless the same override
//   is set, or this run is the track switch an operator pressed: STAGE_UPDATE_CHECKOUT
//   with STAGE_UPDATE_STEP_DOWN naming exactly this tag, a release on the chosen
//   track. updater.ts sets that for switchTrack's launch alone. Its signature is
//   still checked.
// - No tag means the track has never released and the box follows its branch tip,
//   which nothing signs. Allowed only when the track has no release tags at all,
//   and never on a box already running FIRST_SIGNED or later: the track's tags come
//   from the fetch, so an origin that moved them off the branch would otherwise
//   steer a box that has run signed code onto an unsigned tip. The hand-set
//   override lets such a box follow a tip on purpose, logged as unverified.
//
// The server never passes STAGE_UPDATE_ALLOW_UNSIGNED on (main/services/update/
// git-strategy.ts blanks it), so the override reaches this only from a hand-run update.

import { execFileSync } from "node:child_process";
import { compareTags, isOnTrack, latestOnTrack, parseTag, type ParsedTag } from "../main/services/release-tags.ts";
import { isMain } from "./is-main.ts";

/** The first release that publishes a signed manifest. Every tag from here on is verified. */
export const FIRST_SIGNED = "v1.31.0-beta.12";

/** Exit statuses, as the update scripts read them. */
export const GO_VERIFY = 0;
export const REFUSE = 1;
export const GO_UNVERIFIED = 3;

export interface GateInput {
  /** The release tag the server pinned; empty when the track has never released. */
  tag: string;
  branch: string;
  /** package.json's version at HEAD, or null when it cannot be read. */
  installed: string | null;
  /** Release tags reachable from origin/<branch>, read only when no tag is given; null when they cannot be listed. */
  trackTags: () => string[] | null;
  /** STAGE_UPDATE_CHECKOUT: this run switches tracks. */
  checkout: boolean;
  /** STAGE_UPDATE_STEP_DOWN: the one tag a track switch may step down to, or empty. */
  stepDown: string;
  /** STAGE_UPDATE_ALLOW_UNSIGNED=1, set by hand. */
  allowUnsigned: boolean;
  /** The box runs Windows, so a hand-run update is update.ps1. */
  windows: boolean;
}

export interface GateDecision {
  status: typeof GO_VERIFY | typeof REFUSE | typeof GO_UNVERIFIED;
  lines: string[];
}

/** Text from outside this script fitted to one short printable line for the log.
 *  Not main/services/scrub.ts: plain node runs this script (an install may not have
 *  fetched its dependencies yet), and scrub.ts imports by `.js` specifiers that only
 *  tsx resolves. Stricter than scrub(): an allowlist, so nothing but a tag's or a
 *  branch's characters can reach the line. */
function shown(text: string): string {
  return text.replace(/[^0-9A-Za-z._/+-]/g, "?").slice(0, 80);
}

export function decide(i: GateInput): GateDecision {
  const refuse = (line: string): GateDecision => ({ status: REFUSE, lines: [`[update] ${line}; nothing was changed`] });
  const branch = shown(i.branch);
  const installed = i.installed === null ? null : parseTag(`v${i.installed.replace(/^v/, "")}`);
  const first = parseTag(FIRST_SIGNED) as ParsedTag;

  if (i.tag === "") {
    if (!installed) return refuse(`no release tag was given and the installed version could not be read from HEAD:package.json - refusing to follow the tip of ${branch} unverified`);
    // Read from the installed tree, not the fetch, so an origin cannot talk it down.
    if (compareTags(installed, first) >= 0) {
      if (i.allowUnsigned) {
        return {
          status: GO_UNVERIFIED,
          lines: [`[update] following the tip of origin/${branch} UNVERIFIED over the signed ${installed.tag}, because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`],
        };
      }
      return refuse(
        `no release tag was given, but the installed ${installed.tag} is a signed release - refusing to follow the tip of ${branch} unverified ` +
          "(to follow it on purpose, run the update by hand with STAGE_UPDATE_ALLOW_UNSIGNED=1)",
      );
    }
    const tags = i.trackTags();
    if (tags === null) return refuse(`no release tag was given and the release tags on ${branch} could not be listed - refusing to follow its tip unverified`);
    const newest = latestOnTrack(tags, i.branch);
    if (newest) return refuse(`no release tag was given, but ${branch} has releases (newest ${shown(newest.tag)}) - refusing to follow its tip unverified`);
    return { status: GO_UNVERIFIED, lines: [`[update] following the tip of origin/${branch}, which has never released: unverified, since no signed release exists to check it against`] };
  }

  const target = parseTag(i.tag);
  if (!target) return refuse(`${shown(i.tag)} is not a release tag - refusing`);
  if (!installed) return refuse(`the installed version could not be read from HEAD:package.json, so a downgrade cannot be told from an update - refusing ${target.tag}`);
  const lines: string[] = [];

  if (compareTags(target, first) < 0) {
    if (!i.allowUnsigned) {
      return refuse(
        `${target.tag} is older than ${FIRST_SIGNED}, the first release with a signed manifest - refusing a rollback to code that cannot be verified. ` +
          (i.windows
            ? "To roll back on purpose, run scripts\\update.ps1 by hand with $env:STAGE_UPDATE_ALLOW_UNSIGNED=1 and $env:STAGE_UPDATE_CHECKOUT=1"
            : "To roll back on purpose, run scripts/update.sh by hand with STAGE_UPDATE_ALLOW_UNSIGNED=1 and STAGE_UPDATE_CHECKOUT=1"),
      );
    }
    return {
      status: GO_UNVERIFIED,
      lines: [`[update] ${target.tag} is older than ${FIRST_SIGNED}, the first release with a signed manifest: installing it unverified over ${installed.tag} because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`],
    };
  }

  if (compareTags(target, installed) < 0) {
    if (i.allowUnsigned) {
      lines.push(`[update] ${target.tag} is older than the installed ${installed.tag}: allowed because STAGE_UPDATE_ALLOW_UNSIGNED=1 is set`);
    } else if (i.checkout && i.stepDown === i.tag && isOnTrack(target, i.branch)) {
      lines.push(`[update] the track switch to ${branch} steps down from ${installed.tag} to ${target.tag}, the newest release on ${branch}: allowed for this switch only`);
    } else {
      const why =
        i.stepDown === ""
          ? ""
          : !i.checkout
            ? " (a step down is allowed only on a track switch)"
            : i.stepDown !== i.tag
              ? ` (this track switch may step down only to ${shown(i.stepDown)})`
              : ` (${target.tag} is not a release on ${branch})`;
      return refuse(`${target.tag} is older than the installed ${installed.tag} - refusing a downgrade${why}`);
    }
  }
  return { status: GO_VERIFY, lines };
}

/** The checkout's own answers, from git: the installed version and the track's tags. */
function fromCheckout(tag: string, branch: string, env: NodeJS.ProcessEnv): GateInput {
  const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  let installed: string | null;
  try {
    const version = (JSON.parse(git(["show", "HEAD:package.json"])) as { version?: unknown }).version;
    installed = typeof version === "string" ? version : null;
  } catch {
    installed = null; // unreadable: decide() refuses rather than guess
  }
  return {
    tag,
    branch,
    installed,
    trackTags: () => {
      try {
        return git(["tag", "--list", "v[0-9]*", "--merged", `origin/${branch}`]).split("\n").map((t) => t.trim()).filter(Boolean);
      } catch {
        return null;
      }
    },
    checkout: Boolean(env.STAGE_UPDATE_CHECKOUT),
    stepDown: env.STAGE_UPDATE_STEP_DOWN ?? "",
    allowUnsigned: env.STAGE_UPDATE_ALLOW_UNSIGNED === "1",
    windows: process.platform === "win32",
  };
}

function main(): void {
  const [branch = "", tag = ""] = process.argv.slice(2);
  if (!branch) {
    console.log("[update] update-gate.ts needs <branch> [<tag>] - refusing; nothing was changed");
    process.exit(REFUSE);
  }
  const d = decide(fromCheckout(tag, branch, process.env));
  for (const line of d.lines) console.log(line);
  process.exit(d.status);
}

if (isMain(import.meta.url, process.argv[1])) main();

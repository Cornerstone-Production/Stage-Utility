// Flags a patch-level commit (fix, perf or polish) that LOOKS like it belongs to a
// feature built this cycle, so the author is reminded to add the `Beta-only: true`
// trailer documented in docs/contributing.md.
//
// The heuristic: for every non-merge patch-level commit in `<base>..HEAD`
// without the trailer already, look at the files it touches. If at least one
// of them was ALSO touched by a `feat:` commit since the last stable tag
// (highest `vX.Y.Z` with no `-`) — not just since `<base>`, because the
// feature may have landed in an earlier PR this cycle — the commit is flagged as
// probably belonging to that feature. A polish to a feature built in the same
// cycle is as beta-only as a fix to it: nobody upgrading from stable ever saw
// the unpolished version.
//
// What it CANNOT see: a fix to old code that happens to touch a file a
// feature also edited is a false positive — sharing a file does not mean
// sharing a bug. And a fix to a genuinely new feature, in a file no `feat:`
// commit happened to touch, is missed entirely. Only the author knows whether
// the bug ever reached a released version — see docs/contributing.md,
// "Beta-only: true".
//
// This is a heuristic and a warning, not a gate: it ALWAYS exits 0. Flagged
// commits are still printed loudly, and get a GitHub Actions `::warning::`
// annotation when running in Actions, so they are hard to miss without ever
// failing the job.
//
//   node scripts/check-beta-only.ts <base-ref>

import { execFileSync } from "node:child_process";
import { isMain } from "./is-main.ts";
import { BETA_ONLY_TRAILER, parseSubject } from "../main/services/commit-subject.ts";
import COMMIT_TYPE_FILE from "../main/services/commit-types.json" with { type: "json" };

/** A capability (`feat`, and the patch-level `add`) is what a beta-only fix repairs; it is never beta-only itself. */
const FEAT_TYPES = new Set<string>(COMMIT_TYPE_FILE.capability);
const PATCH_TYPES = new Set<string>(COMMIT_TYPE_FILE.patch.filter((t) => !FEAT_TYPES.has(t)));
const typeOf = (subject: string) => parseSubject(subject)?.type ?? "";

function git(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" });
}

function lastStableTag(): string | null {
  let out: string;
  try {
    out = git(["tag", "-l", "v*", "--sort=-v:refname"]);
  } catch {
    return null;
  }
  const tags = out.split("\n").filter(Boolean);
  return tags.find((t) => !t.includes("-")) ?? null;
}

function commitFiles(sha: string): string[] {
  // -z: git quotes a non-ASCII or special file name unless the list is NUL-separated.
  return git(["show", "--name-only", "-z", "--format=", sha])
    .split("\0")
    .filter(Boolean);
}

/**
 * feat: commits since the stable tag, each with the files they touched, so a
 * fix's files can be checked against them for overlap.
 */
function featCommitsSince(stableTag: string): { sha: string; subject: string; files: string[] }[] {
  const shas = git(["log", "--no-merges", "--format=%H", `${stableTag}..HEAD`])
    .split("\n")
    .filter(Boolean);

  const feats: { sha: string; subject: string; files: string[] }[] = [];
  for (const sha of shas) {
    const subject = git(["log", "-1", "--format=%s", sha]).trim();
    if (!FEAT_TYPES.has(typeOf(subject))) continue;
    feats.push({ sha, subject, files: commitFiles(sha) });
  }
  return feats;
}

export interface BetaOnlyCandidate {
  sha: string;
  subject: string;
  sharedWith: { sha: string; subject: string; file: string }[];
}

export function findBetaOnlyCandidates(base: string, stableTag: string): BetaOnlyCandidate[] {
  const feats = featCommitsSince(stableTag);

  const shas = git(["log", "--no-merges", "--format=%H", `${base}..HEAD`])
    .split("\n")
    .filter(Boolean);

  const flagged: BetaOnlyCandidate[] = [];
  for (const sha of shas) {
    const subject = git(["log", "-1", "--format=%s", sha]).trim();
    if (!PATCH_TYPES.has(typeOf(subject))) continue;

    const body = git(["log", "-1", "--format=%b", sha]);
    if (BETA_ONLY_TRAILER.test(body)) continue;

    const files = commitFiles(sha);
    if (files.length === 0) continue;

    const sharedWith: BetaOnlyCandidate["sharedWith"] = [];
    for (const feat of feats) {
      const sharedFile = files.find((f) => feat.files.includes(f));
      if (sharedFile) {
        sharedWith.push({ sha: feat.sha.slice(0, 7), subject: feat.subject, file: sharedFile });
      }
    }

    if (sharedWith.length > 0) {
      flagged.push({ sha: sha.slice(0, 7), subject, sharedWith });
    }
  }
  return flagged;
}

function main() {
  const base = process.argv[2];
  if (!base) {
    console.error("Usage: node scripts/check-beta-only.ts <base-ref>");
    process.exitCode = 0;
    return;
  }

  const stableTag = lastStableTag();
  if (!stableTag) {
    console.log("No stable tag (vX.Y.Z with no pre-release suffix) found — nothing to compare against.");
    return;
  }

  const flagged = findBetaOnlyCandidates(base, stableTag);

  if (flagged.length === 0) {
    console.log(`Checked every ${[...PATCH_TYPES].join("/")} commit against ${stableTag} — none looked beta-only.`);
    return;
  }

  for (const { sha, subject, sharedWith } of flagged) {
    const line = `${sha} ${subject}`;
    console.log(line);
    for (const { sha: featSha, subject: featSubject, file } of sharedWith) {
      const hint = `shares ${file} with feat ${featSha} "${featSubject}"; if this change belongs to that feature, add the trailer "Beta-only: true"`;
      console.log(`  ${hint}`);
      if (process.env.GITHUB_ACTIONS) {
        console.log(`::warning::${line} — ${hint}`);
      }
    }
  }
}

// Only when run directly, so findBetaOnlyCandidates can be imported by a test.
if (isMain(import.meta.url, process.argv[1])) main();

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
// This is a heuristic and a warning, not a gate: a flagged commit never fails it.
// Flagged commits are still printed loudly, and get a GitHub Actions `::warning::`
// annotation when running in Actions, so they are hard to miss without ever
// failing the job. Only a usage error (no base ref) exits non-zero, with 2.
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
  // No output cap: Node's default (1 MiB) is smaller than one release cycle's log, and a cycle only grows.
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: Infinity });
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

interface CommitRecord {
  sha: string;
  subject: string;
  body: string;
  files: string[];
}

/**
 * Every non-merge commit in `range`, with its subject, body and files, in ONE git
 * read: a release cycle is hundreds of commits, and a process per commit per field
 * took minutes. Records start at RS and the fields are NUL-separated; `-z` also
 * keeps git from quoting a non-ASCII or special file name.
 */
function readCommits(range: string): CommitRecord[] {
  return git(["log", "--no-merges", "--name-only", "-z", "--format=%x1e%H%x00%s%x00%b%x00", range])
    .split("\x1e")
    .filter(Boolean)
    .map((record) => {
      const [sha = "", subject = "", body = "", , first = "", ...rest] = record.split("\0");
      // The format's last NUL is followed by an empty field and a newline before the first name, whatever -z says.
      return { sha: sha.trim(), subject: subject.trim(), body, files: [first.replace(/^\n/, ""), ...rest].filter(Boolean) };
    });
}

export interface BetaOnlyCandidate {
  sha: string;
  subject: string;
  sharedWith: { sha: string; subject: string; file: string }[];
}

export function findBetaOnlyCandidates(base: string, stableTag: string): BetaOnlyCandidate[] {
  const feats = readCommits(`${stableTag}..HEAD`).filter((c) => FEAT_TYPES.has(typeOf(c.subject)));

  const flagged: BetaOnlyCandidate[] = [];
  for (const { sha, subject, body, files } of readCommits(`${base}..HEAD`)) {
    if (!PATCH_TYPES.has(typeOf(subject))) continue;
    if (BETA_ONLY_TRAILER.test(body)) continue;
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
    // A usage error is not a finding: a workflow that lost its base ref would otherwise
    // pass having checked nothing.
    console.error("Usage: node scripts/check-beta-only.ts <base-ref>");
    process.exitCode = 2;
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

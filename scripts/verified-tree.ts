#!/usr/bin/env node
// verified-tree.ts — has the tree a push to main carries already passed the release gate on beta?
//
//   node --no-warnings scripts/verified-tree.ts        (in release.yml; writes `verified` to $GITHUB_OUTPUT)
//
// A stable release is beta merged into main, so the tree main is handed is beta's, which
// the release run on beta lint-checked, type-checked, built and tested minutes or days
// earlier. Running that gate again is five minutes of proving nothing new. Not quite the
// same tree, though: beta's tip is the `chore(release)` bump the beta release pushed with
// [skip ci], so it was never itself verified, and it differs from the verified commit
// before it in the version field of package.json and package-lock.json, and nowhere else.
//
// So the answer is yes only when a release run whose every verify job passed marked a
// commit this push contains with its `build` status, and the only difference between that
// commit's tree and this one is the project's own version in those two files (compared as
// parsed JSON, so a dependency's version changing in the lockfile is a difference). Anything
// else, an API that does not answer, a branch that is not main: the answer is no, and the
// gate runs as it always did. This script never fails the workflow; it only ever saves the
// gate a run.
//
// Found through the commit's status, not the run's own commit: beta releases on a schedule,
// and a scheduled run's head_sha is main's, whatever it tested.

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { isMain } from "./is-main.ts";

const VERSION_FILES = new Set(["package.json", "package-lock.json"]);
/**
 * A run as the Actions API describes it, kept only when its commit and link have the shapes
 * GitHub gives them. Both end up in $GITHUB_OUTPUT and a workflow command, where a newline
 * in either would write a line of its own, so anything else is not trusted as a verified run.
 */
export function trustedRun(run: { head_sha?: unknown; html_url?: unknown }): { sha: string; url: string } | null {
  const sha = typeof run.head_sha === "string" && /^[0-9a-f]{40}$/.test(run.head_sha) ? run.head_sha : null;
  const url = typeof run.html_url === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(run.html_url) ? run.html_url : null;
  return sha && url ? { sha, url } : null;
}

/**
 * Whether a run is release.yml on beta or main, as the Actions API describes it: the only
 * runs whose `build` status says the gate passed. An hourly beta run is a schedule, whose
 * branch is main; a dispatch on any other branch is refused before the gate.
 */
export function releaseRun(run: { path?: unknown; head_branch?: unknown }): boolean {
  return run.path === ".github/workflows/release.yml" && (run.head_branch === "beta" || run.head_branch === "main");
}

const RUN_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/(\d+)$/;

/** The release.yml jobs that make up the gate, as the Actions API names them. */
export const GATE_JOBS = ["verify lint, type-check, build", "verify tests (1/4)", "verify tests (2/4)", "verify tests (3/4)", "verify tests (4/4)"];

/**
 * A version file with the project's own version taken out: package.json's `version`, and
 * package-lock.json's `version` and `packages[""].version`. Nothing else: the lockfile has
 * a `version` for every dependency, and one of those changing is a real change.
 */
export function withoutOwnVersion(name: string, text: string): string {
  const doc = JSON.parse(text);
  delete doc.version;
  if (name === "package-lock.json" && doc.packages?.[""]) delete doc.packages[""].version;
  return JSON.stringify(doc);
}

/** Whether a run's jobs (the Actions API's `jobs` array) include every gate job, each a success. */
export function gatePassed(jobs: { name: string; conclusion: string | null }[]): boolean {
  return GATE_JOBS.every((name) => jobs.some((j) => j.name === name && j.conclusion === "success"));
}

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/** Whether commit `from` is in HEAD's history and its tree differs from HEAD's only in the project's own version. */
export function sameButVersion(from: string, cwd = process.cwd()): boolean {
  try {
    git(["merge-base", "--is-ancestor", from, "HEAD"], cwd);
  } catch {
    return false;
  }
  const changed = git(["diff", "--name-only", "--no-renames", from, "HEAD"], cwd).split("\n").filter(Boolean);
  for (const name of changed) {
    if (!VERSION_FILES.has(name)) return false;
    try {
      if (withoutOwnVersion(name, git(["show", `${from}:${name}`], cwd)) !== withoutOwnVersion(name, git(["show", `HEAD:${name}`], cwd))) return false;
    } catch {
      return false; // added, removed or not JSON: not a version bump
    }
  }
  return true;
}

async function getJson(url: string, token: string | undefined): Promise<any> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

/** The newest commit in HEAD's history whose tree this one matches and that a release run marked as gated, or null. */
export async function findVerified({
  api,
  repo,
  token,
  cwd,
  commits = 20,
}: {
  api: string;
  repo: string | undefined;
  token: string | undefined;
  cwd: string;
  commits?: number;
}): Promise<{ sha: string; url: string } | null> {
  for (const sha of git(["rev-list", `--max-count=${commits}`, "HEAD"], cwd).split("\n").filter(Boolean)) {
    if (!sameButVersion(sha, cwd)) continue;
    // Newest first, so this is the commit's current word: a later failure stands over an
    // earlier pass.
    const statuses: { context?: unknown; state?: unknown; target_url?: unknown }[] = await getJson(`${api}/repos/${repo}/commits/${sha}/statuses?per_page=100`, token);
    const status = statuses.find((st) => st.context === "build");
    if (status?.state !== "success") continue;
    const id = RUN_URL.exec(String(status.target_url ?? ""))?.[1];
    if (!id) continue;
    const run = await getJson(`${api}/repos/${repo}/actions/runs/${id}`, token);
    const trusted = releaseRun(run) ? trustedRun({ head_sha: sha, html_url: run.html_url }) : null;
    if (!trusted) continue;
    const { jobs } = await getJson(`${run.jobs_url}?per_page=100`, token);
    if (gatePassed(jobs ?? [])) return trusted;
  }
  return null;
}

async function main() {
  const out = (k: string, v: string) => {
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
  };
  // The branch the release run's target job resolved: under a schedule GITHUB_REF is main's.
  if (process.env.TARGET_BRANCH !== "main") {
    console.log(`${process.env.TARGET_BRANCH ?? "no branch"} is not main: the gate runs.`);
    out("verified", "false");
    return;
  }
  try {
    const found = await findVerified({
      api: process.env.GITHUB_API_URL ?? "https://api.github.com",
      repo: process.env.GITHUB_REPOSITORY,
      token: process.env.GH_TOKEN,
      cwd: process.cwd(),
    });
    if (found) {
      console.log(`::notice title=Gate::this tree passed the gate on beta at ${found.sha.slice(0, 8)} (${found.url}), and differs from it only in the version, so it is not run again.`);
      out("verified", "true");
      out("sha", found.sha);
      out("url", found.url);
    } else {
      console.log("No beta run passed the gate on this tree, version aside: the gate runs.");
      out("verified", "false");
    }
  } catch (err) {
    // The ternary errorMessage() replaces, kept here on purpose: this runs on a runner that installs
    // nothing, and main/ imports its own modules as `.js`, which plain Node cannot resolve.
    // eslint-disable-next-line no-restricted-syntax
    console.log(`::warning title=Gate::could not tell whether beta verified this tree (${err instanceof Error ? err.message : String(err)}), so the gate runs.`);
    out("verified", "false");
  }
}

if (isMain(import.meta.url, process.argv[1])) await main();

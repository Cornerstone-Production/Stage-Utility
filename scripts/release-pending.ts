#!/usr/bin/env node
// release-pending.ts — has beta anything for the hourly release run to test and release?
//
//   scripts/release-pending.sh <rev>      (in release.yml; asks git and the statuses API,
//                                          then runs this with the env below, which writes
//                                          `release` to $GITHUB_OUTPUT)
//
// Beta releases on a schedule, so most runs find nothing new, and a run that finds nothing
// must end in seconds rather than spend the gate on a tree it has already judged.
// scripts/release-pending.sh asks git and the statuses API; this file only decides, so a
// test can drive every case without either.
//
//   HEAD_SHA     beta's head
//   HEAD_IS_BUMP "true" when the head is a `chore(release): v…` commit
//   TAG          the nearest tag behind the head, of any kind, as Decide the version
//                measures from; empty when there is none
//   HEAD_IN_TAG  "true" when any v* tag, beta or stable, already contains the head
//   COMMITS      non-merge commits in TAG..HEAD
//   LEVEL        scripts/release-level.sh over TAG..HEAD: major, minor, patch or none
//   BUILD        the head's `build` commit status (success, failure, or empty for none)
//   DISPATCH     "true" for a run started by hand

import * as fs from "node:fs";
import { isMain } from "./is-main.ts";

export type Pending = {
  sha: string;
  isBump: boolean;
  tag: string;
  headInTag: boolean;
  commits: number;
  level: string;
  build: string;
  dispatch: boolean;
};

/** Whether to run the gate and release, and the `[release]` line that says why. */
export function decide(p: Pending): { release: boolean; line: string } {
  const since = p.tag || "the beginning";
  if (p.tag && (p.isBump || p.headInTag || p.commits === 0)) return { release: false, line: `[release] nothing new since ${p.tag}` };
  // An hourly run that re-ran the gate on a head it already judged would do it every hour
  // until the next merge. A hand-started run is the way to ask again (a flaky test, say).
  if (!p.dispatch && p.build === "failure") {
    return { release: false, line: `[release] nothing new since ${since}: the gate already failed on ${p.sha}; merge a fix, or dispatch the workflow to run it again` };
  }
  // Passed, and nothing in it ships: a chore-only merge, or main merged back after a stable
  // release. A releasable head that passed but did not tag (a failed signing key, say) is
  // released again on the next run.
  if (!p.dispatch && p.build === "success" && p.level === "none") {
    return { release: false, line: `[release] nothing new since ${since}: ${p.sha} already passed the gate and carries nothing releasable` };
  }
  const what = p.tag ? `${p.commits} commit(s) since ${p.tag}` : "no beta tag yet";
  return { release: true, line: `[release] releasing ${p.sha}: ${what}` };
}

function main() {
  const env = process.env;
  const { release, line } = decide({
    sha: env.HEAD_SHA ?? "",
    isBump: env.HEAD_IS_BUMP === "true",
    tag: env.TAG ?? "",
    headInTag: env.HEAD_IN_TAG === "true",
    commits: Number(env.COMMITS ?? "0"),
    level: env.LEVEL ?? "",
    build: env.BUILD ?? "",
    dispatch: env.DISPATCH === "true",
  });
  console.log(line);
  if (!release) console.log(`::notice title=No release::${line}`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `release=${release}\n`);
}

if (isMain(import.meta.url, process.argv[1])) main();

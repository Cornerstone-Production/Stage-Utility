#!/usr/bin/env node
// release-pending.ts — has beta anything for a release run to test and release?
//
//   scripts/release-pending.sh <rev>      (in release.yml; asks git, then runs this with
//                                          the env below, which writes `release` to
//                                          $GITHUB_OUTPUT)
//
// A run that finds nothing new must end in seconds rather than spend the gate on a tree
// already released. scripts/release-pending.sh asks git; this file only decides, so a test
// can drive every case without it.
//
//   HEAD_SHA     beta's head
//   HEAD_IS_BUMP "true" when the head is a `chore(release): v…` commit
//   TAG          the nearest tag behind the head, of any kind, as Decide the version
//                measures from; empty when there is none
//   HEAD_IN_TAG  "true" when any v* tag, beta or stable, already contains the head
//   COMMITS      non-merge commits in TAG..HEAD

import * as fs from "node:fs";
import { isMain } from "./is-main.ts";

export type Pending = {
  sha: string;
  isBump: boolean;
  tag: string;
  headInTag: boolean;
  commits: number;
};

/** Whether to run the gate and release, and the `[release]` line that says why. */
export function decide(p: Pending): { release: boolean; line: string } {
  if (p.tag && (p.isBump || p.headInTag || p.commits === 0)) return { release: false, line: `[release] nothing new since ${p.tag}` };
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
  });
  console.log(line);
  if (!release) console.log(`::notice title=No release::${line}`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `release=${release}\n`);
}

if (isMain(import.meta.url, process.argv[1])) main();

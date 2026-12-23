#!/usr/bin/env node
// release-latest.ts — is this stable release the newest one, and so the one marked Latest?
//
//   node --no-warnings scripts/release-latest.ts <version> < tags
//                                     (in release.yml's artifacts job, before a stable release is
//                                      created; writes `latest` to $GITHUB_OUTPUT)
//
// stdin is every published stable release's tag, one per line. A stopped stable release can be
// re-run after a newer one has shipped, and `gh release create --latest` would then point
// releases/latest, and every install command that resolves it, back at the older version. So
// a release is Latest only when its version is above every published stable one, by semver
// precedence (main/services/release-tags.ts), never by date. Anything that is not a release tag
// is ignored, and so is a prerelease.

import * as fs from "node:fs";

import { compareTags, latestOnTrack, parseTag } from "../main/services/release-tags.ts";
import { isMain } from "./is-main.ts";

/** Whether `version` is above every stable tag in `tags`, and the newest of those; null for a version that is not a stable release's. */
export function latestDecision(version: string, tags: string[]): { latest: boolean; newest: string | null } | null {
  const mine = parseTag(`v${version}`);
  if (!mine || mine.pre.length > 0) return null;
  const newest = latestOnTrack(tags, "main");
  return { latest: newest === null || compareTags(mine, newest) > 0, newest: newest?.tag ?? null };
}

function main() {
  const version = process.argv[2] ?? "";
  const decision = latestDecision(version, fs.readFileSync(0, "utf8").split("\n"));
  if (!decision) {
    console.log(`::error title=Latest release::[release] '${version}' is not a stable release version, so whether it is the newest cannot be told and it is not published`);
    process.exit(1);
  }
  if (decision.latest) {
    console.log(`[release] v${version} is newer than every published stable release${decision.newest ? ` (the newest is ${decision.newest})` : ""}; marking it Latest`);
  } else {
    console.log(`[release] v${version} is not newer than ${decision.newest}, already published; publishing v${version} without marking it Latest, so releases/latest stays at ${decision.newest}`);
  }
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `latest=${decision.latest}\n`);
}

if (isMain(import.meta.url, process.argv[1])) main();

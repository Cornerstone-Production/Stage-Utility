#!/usr/bin/env node
// release-assets.ts — which of a release's assets did it go out without?
//
//   node --no-warnings scripts/release-assets.ts      (in release.yml's artifacts job; reads the
//                                                      env below, writes `missing`)
//
// A release can be published short of its assets: one of the helper's macOS jobs never got a
// runner, say, and the release went out without that architecture, since a tag with no release
// is a deployment that cannot update. Releases here are immutable once published, so nothing
// can be added afterwards; this names what is missing, on the run page and in the log, so the
// gap is seen rather than found by a Mac that cannot install the helper.
//
//   ARCHIVES   the archive names the archives job built, one per line
//   HELPER     "true" when the tagged tree builds the Mac output helper
//   ARCHES     the helper's architectures, space-separated
//   PRESENT    the asset names the release has, one per line
//   COMMIT     the commit the release job tagged, which the release-commit asset names
//   V          the version, for the log line

import * as fs from "node:fs";
import { isMain } from "./is-main.ts";
import { releaseCommitAsset } from "../main/services/update/release-commit-asset.ts";

/** Every asset a release of this tree carries. */
export function expectedAssets({ archives, helper, arches, commit }: { archives: string[]; helper: boolean; arches: string[]; commit: string }): string[] {
  const zips = helper ? arches.map((a) => `StageUtilityOutput-${a}.zip`) : [];
  return [...archives, "kiosk-windows.ps1.sig", releaseCommitAsset(commit || "<commit>"), ...zips.flatMap((z) => [z, `${z}.sig`])].sort();
}

/** The expected assets the release does not have. */
export function missingAssets(expected: string[], present: string[]): string[] {
  const has = new Set(present);
  return expected.filter((name) => !has.has(name));
}

/** The `[release]` line for what is missing, or null when nothing is. */
export function missingLine(version: string, missing: string[]): string | null {
  if (missing.length === 0) return null;
  return `[release] v${version} published without: ${missing.join(", ")}; a published release cannot be added to, so the next release carries them`;
}

function main() {
  const env = process.env;
  const lines = (s: string | undefined) => (s ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const expected = expectedAssets({ archives: lines(env.ARCHIVES), helper: env.HELPER === "true", arches: (env.ARCHES ?? "").split(/\s+/).filter(Boolean), commit: env.COMMIT ?? "" });
  const missing = missingAssets(expected, lines(env.PRESENT));
  const line = missingLine(env.V ?? "", missing);
  if (line) {
    console.log(line);
    console.log(`::error title=Release assets::${line}`);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `\n${line}\n`);
  } else {
    console.log(`[release] v${env.V} has all ${expected.length} assets`);
  }
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `missing=${missing.join(" ")}\n`);
}

if (isMain(import.meta.url, process.argv[1])) main();

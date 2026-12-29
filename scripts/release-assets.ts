#!/usr/bin/env node
// release-assets.ts — is this release complete, and what is it missing?
//
//   node --no-warnings scripts/release-assets.ts      (in release.yml's artifacts job, before the
//                                                      release is created; reads the env below)
//
// The one completeness check. Releases here are immutable once published, so nothing can be
// added afterwards: a stable release missing any asset is stopped before it is created, naming
// every missing file and the jobs to re-run. So is any release whose signature set is not
// attached, a beta included: a release is published signed or not at all. A beta short of an
// archive or a helper zip is published as it is, with the gap named on the run page, since a
// tag with no release is a deployment that cannot update and the next hour's beta carries what
// is missing. A release published already (a re-run after a beta went out) is only named.
//
//   V               the version
//   HELPER          "true" when the tagged tree builds the Mac output helper
//   ARCHES          the helper's architectures, space-separated
//   PRESENT         the asset names the release will have (or has, when PUBLISHED), one per line
//   PRE             "true" for a prerelease
//   PUBLISHED       "true" when the release exists already
//   RELEASE_RESULT  the release job's result; anything but "success" means it failed after it
//                   tagged, and re-running it would stand the run down with the tag unpublished
//   GATE_RESULT     the helper-gate job's result; when it did not succeed, a re-run of `helper`
//                   alone skips again, so the gate is the job to re-run
//   UNSIGNED        why the choose step attached no signature set, when it did not (the file
//                   the create step refuses on); empty when the set is attached

import * as fs from "node:fs";
import { isMain } from "./is-main.ts";

/**
 * The platforms scripts/build-artifacts.sh builds an archive for (its PLATFORMS;
 * release-assets.test.ts holds the two equal). The expected archives come from
 * here, not from what the build left in dist/: a platform that built nothing is
 * missing from both, and the release would read as complete.
 */
export const ARCHIVE_PLATFORMS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win-x64",
];

/** Every asset a release of this tree carries. */
export function expectedAssets({ version, helper, arches }: { version: string; helper: boolean; arches: string[] }): string[] {
  const archives = ARCHIVE_PLATFORMS.map((p) => `stage-utility-${version}-${p}.tar.gz`);
  const zips = helper ? arches.map((a) => `StageUtilityOutput-${a}.zip`) : [];
  // release-commit.txt is the manifest a git install checks before it moves to the tag;
  // web-build.tar.gz the pages it then takes, named by web-build.txt.
  return [...archives, "kiosk-windows.ps1.sig", "release-commit.txt", "release-commit.txt.sig", "web-build.tar.gz", "web-build.txt", "web-build.txt.sig", ...zips.flatMap((z) => [z, `${z}.sig`])].sort();
}

/** The expected assets the release does not have. */
export function missingAssets(expected: string[], present: string[]): string[] {
  const has = new Set(present);
  return expected.filter((name) => !has.has(name));
}

/** The `[release]` line for what a published release is missing, or null when nothing is. */
export function missingLine(version: string, missing: string[]): string | null {
  if (missing.length === 0) return null;
  return `[release] v${version} published without: ${missing.join(", ")}; a published release cannot be added to, so the next release carries them`;
}

/** The jobs that make the missing files, in the order the run makes them. */
export function jobsFor(missing: string[]): string[] {
  const jobs = new Set<string>();
  for (const name of missing) {
    // web-build.txt is signed only over an archive: with none, the archives job makes all
    // three, since `sign` runs again after it.
    if (name.startsWith("web-build.txt") && missing.includes("web-build.tar.gz")) continue;
    // The manifest is attached only with a whole signature set, so it is missing when they are.
    if (name.endsWith(".sig") || name === "release-commit.txt" || name === "web-build.txt") jobs.add("sign");
    else if (name.endsWith(".zip")) jobs.add("helper");
    else jobs.add("archives");
  }
  return ["archives", "helper", "sign"].filter((j) => jobs.has(j));
}

/**
 * Why a release missing these files is not published, and how to recover it: a stable release
 * because it cannot be added to once it is out, any release when `unsigned` says why its
 * signature set is not attached. Which re-run is safe depends on the release job: when it
 * succeeded, "Re-run failed jobs" leaves it and its outputs alone; when it failed after it
 * tagged, that button runs it again, it finds the version already tagged and stands down, and
 * every job after it is skipped. The jobs to re-run by hand then start at `helper-gate` in
 * place of `helper` when the gate did not succeed: `helper` builds only on the gate's answer,
 * which a re-run of `helper` does not redo.
 */
export function stopLine(version: string, missing: string[], releaseResult: string, gateResult: string, unsigned = ""): string {
  const jobs = jobsFor(missing).map((j) => `\`${j}\``).join(", ");
  const because = unsigned ? `a release is published signed or not at all, a beta included (${unsigned})` : "a stable release cannot be added to once it is out";
  const why = `[release] v${version} is not published: it is missing ${missing.join(", ")}, and ${because}.`;
  if (releaseResult === "success") {
    return `${why} Re-run failed jobs on this run: it runs the jobs that failed and the jobs after them, this one included; ${jobs} ${jobsFor(missing).length > 1 ? "make" : "makes"} these files, and one of them that did not fail is re-run from its own page instead. The release job succeeded, so it is not re-run, and nothing is tagged or bumped again.`;
  }
  const rerun = jobsFor(missing).map((j) => (j === "helper" && gateResult !== "success" ? "helper-gate" : j));
  return `${why} The release job ended ${releaseResult || "without a result"} after it tagged, so re-run ${rerun.map((j) => `\`${j}\``).join(", ")} from ${rerun.length > 1 ? "their own pages" : "its own page"} on this run (each also re-runs the jobs after it, this one included), and nothing else: a re-run of the release job stands the run down and leaves v${version} unpublished.`;
}

function main() {
  const env = process.env;
  const version = env.V ?? "";
  if (!version) {
    console.log("::error title=Release assets::[release] V is not set, so the release's assets cannot be named");
    process.exit(1);
  }
  const lines = (s: string | undefined) => (s ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const expected = expectedAssets({ version, helper: env.HELPER === "true", arches: (env.ARCHES ?? "").split(/\s+/).filter(Boolean) });
  const missing = missingAssets(expected, lines(env.PRESENT));
  if (missing.length === 0) {
    console.log(`[release] v${version} has all ${expected.length} assets`);
    return;
  }
  // The choose step attaches the whole signature set and the manifest or none of them, so an
  // unsigned release is always missing them, and the create step would refuse it.
  const unsigned = env.PUBLISHED === "true" ? "" : (env.UNSIGNED ?? "").trim();
  const stop = env.PUBLISHED !== "true" && (env.PRE !== "true" || unsigned !== "");
  const line = stop ? stopLine(version, missing, env.RELEASE_RESULT ?? "", env.GATE_RESULT ?? "", unsigned) : missingLine(version, missing)!;
  console.log(line);
  console.log(`::error title=Release assets::${line}`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `\n${line}\n`);
  if (stop) process.exit(1);
}

if (isMain(import.meta.url, process.argv[1])) main();

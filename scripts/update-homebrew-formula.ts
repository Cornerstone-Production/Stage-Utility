#!/usr/bin/env node
// update-homebrew-formula.ts — rewrite the formula for a given release.
//
// A Homebrew formula pins a version and a checksum per platform, so it is stale
// the moment a release is cut. Rewriting it by hand is the kind of step that gets
// skipped, and a formula with a stale checksum fails to install with an error
// that reads like a corrupted download.
//
// Reads the checksums scripts/build-artifacts.sh wrote rather than re-hashing
// anything, so the formula can only ever agree with what was actually built.
//
//   node scripts/update-homebrew-formula.ts <version> --sums path/to/SHA256SUMS [--into <dir>]
//
// SHA256SUMS is local to the build (scripts/build-artifacts.sh writes it beside the
// archives), not a release asset, and is always a path, never fetched here.
//
// The formula is written into <dir> (the tap's Formula/ in release.yml), as
// stage-utility.rb for a release or stage-utility-beta.rb for a prerelease; without
// --into, into packaging/homebrew/. A stable formula already at a higher stable version is
// left as it is: a stopped stable release re-run after a newer one shipped must not
// move every Homebrew install back.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { compareTags, parseTag } from "../main/services/release-tags.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FORMULA = path.join(ROOT, "packaging", "homebrew", "stage-utility.rb");

const version = process.argv[2];
const sumsArg = process.argv.indexOf("--sums");
const intoArg = process.argv.indexOf("--into");
if (!version || sumsArg === -1 || !process.argv[sumsArg + 1] || (intoArg !== -1 && !process.argv[intoArg + 1])) {
  console.error("usage: update-homebrew-formula.ts <version> --sums <SHA256SUMS> [--into <dir>]");
  console.error("  the file is written by scripts/build-artifacts.sh, beside the archives it built");
  process.exit(1);
}

// The version goes into a Ruby file people install from, and into a regex
// replacement. A release version is a number and, for a beta, a dotted tag after
// a hyphen; anything else is refused here, before a byte is written.
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(version)) {
  console.error(`[homebrew] "${version}" is not a release version (1.2.3, or 1.2.3-beta.4) - not updating`);
  process.exit(1);
}

/** The platforms Homebrew can install. Windows is not one of them. */
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

const sums = fs.readFileSync(process.argv[sumsArg + 1], "utf8");

/** platform -> sha256, from the release's own checksum file. */
const bySha = new Map<string, string>();
for (const line of sums.split("\n")) {
  const m = /^([0-9a-f]{64})\s+stage-utility-(.+)-([a-z0-9]+-[a-z0-9]+)\.tar\.gz$/.exec(line.trim());
  if (m && m[2] === version) bySha.set(m[3], m[1]);
}

const missing = PLATFORMS.filter((p) => !bySha.has(p));
if (missing.length) {
  // Better to fail than to publish a formula that half-installs.
  console.error(`[homebrew] no checksum for ${missing.join(", ")} in the release — not updating`);
  process.exit(1);
}

// A prerelease updates the beta formula, a full release the stable one. Two
// formulae exist because a Homebrew install switches tracks by swapping which
// one is installed — brew has no notion of a channel within a single formula.
//
// The beta formula is DERIVED from the stable one rather than kept as a second
// file: two hand-maintained formulae drift, and the drift would only show up
// when someone on the beta track tried to update. The only differences are the
// class name and the conflict declaration.
const isPrerelease = version.includes("-");

/**
 * The formula's top-level `version "…"` line: what precedes the quoted version, the
 * version, and the line's end. The one reader of that line, for writing it, anchoring
 * beside it and reading what a formula already holds.
 */
const VERSION_LINE = /^(\s*version\s+)"([^"]+)"(\n)/m;
const versionIn = (formula: string): string | undefined => VERSION_LINE.exec(formula)?.[2];
const outDir = intoArg === -1 ? path.dirname(FORMULA) : path.resolve(process.argv[intoArg + 1]!);
const target = path.join(outDir, isPrerelease ? "stage-utility-beta.rb" : "stage-utility.rb");

let src = fs.readFileSync(FORMULA, "utf8");
if (isPrerelease) {
  src = src
    .replace(/^class StageUtility\b/m, "class StageUtilityBeta")
    .replace(/^(class StageUtilityBeta.*\n)/m, "$1  # Generated from stage-utility.rb - do not edit by hand.\n");
  // Both formulae install a binary called stage-utility, so brew must be told
  // they cannot coexist. The updater uninstalls one before installing the other;
  // this is what makes a direct `brew install` fail loudly rather than clobber.
  if (!/conflicts_with/.test(src)) {
    // Anchored on the top-level `version` line, NOT on the first `url` - the
    // first url sits inside a per-platform block, and conflicts_with is only
    // valid at formula scope.
    if (versionIn(src) === undefined) {
      console.error("[homebrew] could not find the version line to anchor conflicts_with");
      process.exit(1);
    }
    src = src.replace(VERSION_LINE, (line) => `${line}  conflicts_with "stage-utility", because: "both install a stage-utility binary"\n`);
  }
}
// A replacer function: in a replacement string `$&` and `$1` are substitution patterns.
src = src.replace(VERSION_LINE, (_line, lead: string, _held: string, end: string) => `${lead}"${version}"${end}`);

// Each sha256 sits directly under the url naming its platform, so anchor on that
// rather than on ordering — a reordered formula must not silently mis-assign a
// checksum to the wrong architecture.
// Only the platforms the formula actually has a block for. The release also
// publishes win-x64, which Homebrew does not install.
for (const platform of PLATFORMS) {
  const sha = bySha.get(platform);

  // Re-assert the shape here, at the point of use. The parse regex above already
  // constrains this to 64 hex characters, but that is thirty lines away, and
  // this value comes off the network and ends up in a file people install from.
  // A later edit that loosens the parser must not be able to widen what gets
  // written, and the guarantee should be readable where it matters.
  if (!/^[0-9a-f]{64}$/.test(sha ?? "")) {
    console.error(`[homebrew] checksum for ${platform} is not a sha256 digest — not updating`);
    process.exit(1);
  }

  const re = new RegExp(
    `(url "[^"]*stage-utility-#\\{version\\}-${platform}\\.tar\\.gz"\\s*\\n\\s*sha256 ")[0-9a-f]{64}(")`,
  );
  if (!re.test(src)) {
    console.error(`[homebrew] could not find the ${platform} block in the formula`);
    process.exit(1);
  }
  // A replacer function, not a template string: in a replacement string `$&`,
  // `$1` and friends are substitution patterns. A digest cannot contain them,
  // but relying on that is relying on the check above never being relaxed.
  src = src.replace(re, (_full, before, after) => `${before}${sha}${after}`);
}

// Read and let a missing file be the answer, rather than asking whether it exists
// and then reading it. The two-step version is a check-then-use race: the state it
// tested for can change before the read, and the "does it exist" answer is already
// carried by the read itself.
let existing: string | null = null;
try {
  existing = fs.readFileSync(target, "utf8");
} catch (err) {
  // No formula yet is the create case. Anything else is a real failure.
  if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
}
const held = existing === null ? undefined : versionIn(existing);
const heldTag = held ? parseTag(`v${held}`) : null;
const newTag = parseTag(`v${version}`);
// Only a stable version blocks: a prerelease version in the stable formula (the
// template's own placeholder is one) is no release to protect, and is written over.
const heldStable = heldTag !== null && heldTag.pre.length === 0;
if (!isPrerelease && heldTag && heldStable && newTag && compareTags(heldTag, newTag) > 0) {
  console.log(`[homebrew] ${path.basename(target)} is at ${held}, newer than ${version}; leaving it there rather than moving every Homebrew install back`);
} else if (existing === src) {
  console.log(`[homebrew] ${path.basename(target)} already at ${version}`);
} else {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(target, src);
  if (!isPrerelease && heldTag && !heldStable) console.log(`[homebrew] ${path.basename(target)} held the prerelease version ${held}, which is not a stable release to keep; writing ${version} over it`);
  const what = isPrerelease ? "beta formula" : "formula";
  console.log(`[homebrew] ${what} updated to ${version} (${PLATFORMS.length} platforms)`);
}

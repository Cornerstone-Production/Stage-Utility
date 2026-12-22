// release-first-signed.ts — may the release workflow cut this version, given FIRST_SIGNED?
//
//   node --no-warnings scripts/release-first-signed.ts <version>   (in the checkout, before the tag)
//
// FIRST_SIGNED (main/services/release-tags.ts) is the first release that publishes a
// signed release-commit.txt. A git install verifies every release from it on and treats
// anything older as code nothing can verify (scripts/update-gate.ts). It is a constant
// in the tree, so it is only right if it names the release this tooling first signed.
// .github/workflows/release.yml runs this before it tags, and refuses the cut when:
//
// - the version being cut is older than FIRST_SIGNED: that release is signed, so the
//   constant names a later one and the boxes would treat a signed release as unsigned;
// - a FIRST_SIGNED tag already exists and its release has no release-commit.txt signed
//   by the release signing key in this tree, naming it at its commit: the constant names
//   a release cut before signing (or one whose signing failed), and every box would
//   treat that unsigned release as one it can verify and roll back to. A download that
//   fails refuses too, and says so; a rerun settles it. After a rotation of the release
//   signing key, FIRST_SIGNED's manifest no longer verifies against the tree's key, so
//   the cut stops until FIRST_SIGNED names a release signed with the new key.
//
// Every release this lets through is FIRST_SIGNED or later, so the create step publishes
// it signed or not at all.
//
// Exit 0 to cut, 1 refused (the ::error line says why), anything else a failure of this
// script, which the step also stops on.

import { execFileSync } from "node:child_process";
import { errorMessage } from "../main/services/errors.ts";
import { compareTags, FIRST_SIGNED, parseTag, type ParsedTag } from "../main/services/release-tags.ts";
import { isMain } from "./is-main.ts";
import { verifyRelease } from "./verify-release.ts";

/** Why the cut of `version` is refused, or null when it may go ahead. */
export async function firstSignedRefusal(version: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<string | null> {
  const cut = parseTag(`v${version.replace(/^v/, "")}`);
  if (!cut) return `'${version}' is not a release version, so it cannot be checked against FIRST_SIGNED (${FIRST_SIGNED})`;
  const first = parseTag(FIRST_SIGNED) as ParsedTag;
  if (compareTags(cut, first) < 0) {
    return `FIRST_SIGNED in main/services/release-tags.ts is ${FIRST_SIGNED}, newer than ${cut.tag}, the signed release this run cuts. Set it to ${cut.tag}`;
  }
  let commit: string;
  try {
    commit = execFileSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${FIRST_SIGNED}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null; // not cut yet: this run, or a later one, is the first signed release
  }
  try {
    await verifyRelease(FIRST_SIGNED, commit, fetchImpl);
    return null;
  } catch (err) {
    return `FIRST_SIGNED in main/services/release-tags.ts is ${FIRST_SIGNED}, whose signed manifest does not check out (${errorMessage(err)}). If it was released without one, set FIRST_SIGNED to ${cut.tag}, the release this run cuts; if GitHub could not be reached, rerun`;
  }
}

async function main(): Promise<void> {
  const [version = ""] = process.argv.slice(2);
  const why = await firstSignedRefusal(version);
  if (why) {
    console.log(`::error title=First signed release::${why.replace(/[\r\n]+/g, " ")}`);
    process.exit(1);
  }
  console.log(`[release] FIRST_SIGNED is ${FIRST_SIGNED}; v${version.replace(/^v/, "")} is signed`);
}

if (isMain(import.meta.url, process.argv[1])) await main();

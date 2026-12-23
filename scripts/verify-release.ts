// verify-release.ts — is this release ours? Its signed manifest, checked before a git install moves to it.
//
//   node --no-warnings scripts/verify-release.ts <tag> <commit>
//       run in the checkout after the fetch and before it moves. Downloads the
//       release's release-commit.txt and release-commit.txt.sig from GitHub, and
//       checks them against the release signing key of the tree installed now
//       (HEAD:scripts/kiosk/release-signing.pub.pem, never the fetched one) and
//       <commit>: the one the update script resolved the tag to once, and moves to.
//       The tag is never resolved again here: a tag moved while this downloads (a
//       concurrent `git fetch --tags --force`) would otherwise have its new commit
//       installed under the old one's signature. scripts/update.sh and
//       scripts/update.ps1 call this, from the working tree the box runs now.
//
//   node --no-warnings scripts/verify-release.ts check <manifest> <signature> <public-key> <tag> <commit>
//       the same check over files on disk: scripts/release-signing-dry-run.sh.
//
// Exit 0 and one line saying what verified, or exit 1 and one line saying why not.
// Anything else (a usage error, a crash, a node too old to run it) is a failure of
// this script, which the update scripts also refuse.
//
// The signature is RSA PKCS#1 v1.5 over SHA-256, made by scripts/sign-release-assets.sh,
// as for every other payload a machine updates from. Plain node runs this, as it does
// update-gate.ts: an install may not have fetched its dependencies yet, so nothing here
// imports main/services/capped-download.ts, whose `.js` specifiers only tsx resolves.
// main/services/github-repo.ts imports nothing, so plain node loads it.

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { GITHUB_RELEASE_DOWNLOAD } from "../main/services/github-repo.ts";
import { isMain } from "./is-main.ts";
import { shown } from "./update-log-text.ts";

/** The hosts GitHub redirects a release download to. Nothing else is followed. */
export const ASSET_HOSTS = ["objects.githubusercontent.com", "release-assets.githubusercontent.com"];
/** The manifest is one line and its signature a few hundred bytes. */
export const ASSET_CAP = 4096;
/** The most one file may take, both hops and the body. */
export const ASSET_TIMEOUT_MS = 30_000;

const TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const COMMIT_RE = /^[0-9a-f]{40}$/;
/** The shape of the line the release workflow signs, `<tag> <commit>`: what separates a manifest from an error page. */
const MANIFEST_SHAPE = /^\S+ [0-9a-f]{40}\n$/;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** A refusal: its message is the one line the update scripts log. */
class Refused extends Error {}
/** GitHub answered 404: the release has no such asset, or the tag has no release. */
export class AssetMissing extends Refused {}
/** The manifest and its signature arrived and do not check out against the tree's key. */
export class ManifestRefused extends Refused {}

/** Why a request failed, in a word: a timeout, or the network's error code. */
function failure(err: unknown, timeoutMs: number): string {
  const e = err as { name?: string; cause?: { code?: unknown } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return `no answer within ${timeoutMs / 1000} s`;
  return shown(typeof e?.cause?.code === "string" ? e.cause.code : String(e?.name ?? "error"));
}

/** A body, refused past `cap` bytes by what arrived, never by a declared length. */
async function readCapped(res: Response, cap: number, what: string): Promise<Buffer> {
  if (!res.body) return Buffer.alloc(0);
  const parts: Buffer[] = [];
  let size = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts, size);
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => undefined);
      throw new Refused(`${what} is larger than ${cap} bytes`);
    }
    parts.push(Buffer.from(value));
  }
}

/** One asset of release `tag`. GitHub answers a release download with a redirect to its
 *  asset host: that redirect is followed by hand, once, and only to that host over
 *  HTTPS, so a download cannot be steered anywhere else. */
export async function downloadAsset(tag: string, name: string, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = ASSET_TIMEOUT_MS): Promise<Buffer> {
  const what = `${name} for ${tag}`;
  const signal = AbortSignal.timeout(timeoutMs);
  const get = async (url: string, from: string): Promise<Response> => {
    try {
      return await fetchImpl(url, { redirect: "manual", signal });
    } catch (err) {
      throw new Refused(`could not download ${what}${from} (${failure(err, timeoutMs)})`);
    }
  };
  let res = await get(`${GITHUB_RELEASE_DOWNLOAD}/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`, "");
  let from = "";
  if (REDIRECTS.has(res.status)) {
    const loc = res.headers.get("location") ?? "";
    const to = URL.parse(loc);
    if (!to || to.protocol !== "https:" || !ASSET_HOSTS.includes(to.hostname) || to.port !== "" || to.username !== "" || to.password !== "") {
      // The query string is a signed URL's token: never logged.
      const said = to ? `${shown(to.protocol.replace(/:$/, ""), 8)}://${shown(to.host + to.pathname, 120)}` : "an address that is not a URL";
      throw new Refused(`GitHub sent the download of ${what} to ${said}, which is not its release asset host`);
    }
    from = " from GitHub's asset host";
    res = await get(to.href, from);
  }
  if (res.status !== 200) {
    const why = `could not download ${what} (HTTP ${res.status}${from})`;
    throw res.status === 404 ? new AssetMissing(why) : new Refused(why);
  }
  try {
    return await readCapped(res, ASSET_CAP, what);
  } catch (err) {
    if (err instanceof Refused) throw err;
    throw new Refused(`could not download ${what}${from} (${failure(err, timeoutMs)})`);
  }
}

/** Whether `manifest` is signed by `keyPem` and is exactly the line naming `tag` at
 *  `commit`: null, or why not. The signature first: nothing in the manifest is read
 *  until it is ours. */
export function checkManifest(manifest: Buffer, signature: Buffer, keyPem: string, tag: string, commit: string): string | null {
  if (!COMMIT_RE.test(commit)) return `'${shown(commit)}' is not a full commit sha, so there is nothing to check the manifest against`;
  let ours: boolean;
  try {
    ours = crypto.verify("sha256", manifest, keyPem, signature);
  } catch {
    ours = false; // an unreadable key or signature verifies nothing
  }
  if (!ours) return "release-commit.txt.sig does not verify against the installed release signing key";
  // Byte for byte the line the release workflow signs: one line, nothing more.
  if (!manifest.equals(Buffer.from(`${tag} ${commit}\n`))) {
    // Signed by our key, so it is ours to show, cut to one bounded line.
    const said = manifest.subarray(0, 120).toString("latin1").split("\n")[0].split(" ").map((w) => shown(w, 120)).join(" ");
    return `the signed manifest names '${said}', not ${shown(tag)} at ${commit}`;
  }
  return null;
}

/** Release `tag` at `commit`, checked from the checkout in the working directory. Throws Refused. */
export async function verifyRelease(tag: string, commit: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<string> {
  if (!TAG_RE.test(tag)) throw new Refused(`${shown(tag)} is not a release tag`);
  if (!COMMIT_RE.test(commit)) throw new Refused(`'${shown(commit)}' is not a full commit sha, so there is nothing to check ${tag} against`);
  let keyPem: string;
  try {
    keyPem = execFileSync("git", ["show", "HEAD:scripts/kiosk/release-signing.pub.pem"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Refused(`the installed tree has no release signing key (scripts/kiosk/release-signing.pub.pem) to check ${tag} against`);
  }
  const manifest = await downloadAsset(tag, "release-commit.txt", fetchImpl);
  const signature = await downloadAsset(tag, "release-commit.txt.sig", fetchImpl);
  // A 200 that is no manifest at all (empty, or a proxy's HTML) is the network in the way,
  // not a release signed wrongly: still refused, but not as a verdict on the release.
  // A manifest of the right shape that does not verify, or names another commit, is still
  // ManifestRefused below.
  if (!MANIFEST_SHAPE.test(manifest.toString("latin1"))) throw new Refused(`release-commit.txt for ${tag} came back empty or unreadable`);
  if (signature.length === 0) throw new Refused(`release-commit.txt.sig for ${tag} came back empty or unreadable`);
  const why = checkManifest(manifest, signature, keyPem, tag, commit);
  if (why) throw new ManifestRefused(why);
  return `release-commit.txt is signed by the installed release signing key and names ${tag} at ${commit.slice(0, 12)}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  try {
    if (args[0] === "check") {
      if (args.length !== 6) {
        console.error("usage: verify-release.ts check <manifest> <signature> <public-key> <tag> <commit>");
        process.exit(2);
      }
      const [, manifest, sig, key, tag, commit] = args;
      const why = checkManifest(fs.readFileSync(manifest), fs.readFileSync(sig), fs.readFileSync(key, "utf8"), tag, commit);
      if (why) throw new Refused(why);
      console.log(`release-commit.txt is signed by the given key and names ${tag} at ${commit.slice(0, 12)}`);
      return;
    }
    if (args.length !== 2) {
      console.error("usage: verify-release.ts <tag> <commit> | check <manifest> <signature> <public-key> <tag> <commit>");
      process.exit(2);
    }
    console.log(await verifyRelease(args[0], args[1]));
  } catch (err) {
    if (err instanceof Refused) {
      console.log(err.message);
      process.exit(1);
    }
    // Not a decision: a status of its own, so a caller cannot read it as one.
    console.error(err);
    process.exit(3);
  }
}

if (isMain(import.meta.url, process.argv[1])) await main();

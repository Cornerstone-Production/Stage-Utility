// verify-release.ts — is this release ours? Its signed manifest, checked before a git install moves to it.
//
//   node --no-warnings scripts/verify-release.ts <tag> <commit>
//       run in the checkout after the fetch and before it moves. Downloads the
//       release's release-commit.txt and release-commit.txt.sig from GitHub, and
//       checks them against the release signing key of the tree installed now
//       (HEAD:scripts/kiosk/release-signing.pub.pem, never the fetched one), or the
//       optional second key beside it, release-signing-also.pub.pem: either passes.
//       A signature by neither is not the end when the release also publishes
//       release-commit.txt.next.sig, which is then tried the same way.
//       <commit> is the one the update script resolved the tag to once, and moves to.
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

export const TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
export const COMMIT_RE = /^[0-9a-f]{40}$/;
/** The shape of the line the release workflow signs, `<tag> <commit>\n`, any tag's: what
 *  separates a manifest from an empty body or an error page. */
const MANIFEST_SHAPE = new RegExp(`^${TAG_RE.source.slice(1, -1)} ${COMMIT_RE.source.slice(1, -1)}\\n$`);
/** How much of a body that is no manifest a refusal shows. */
const PREVIEW = 40;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** A refusal: its message is the one line the update scripts log. On its own, a check
 *  that could not be made (a rerun may settle it), never a verdict on the release. */
export class Refused extends Error {}
/** GitHub answered 404: the release has no such asset, or the tag has no release. */
export class AssetMissing extends Refused {}
/** No answer, or no end of one, within the time allowed. */
export class TimedOut extends Refused {}
/** The manifest and its signature arrived and do not check out against the tree's key. */
export class ManifestRefused extends Refused {}

/** A request that failed, saying why in a word: a timeout, or the network's error code. */
function failure(what: string, err: unknown, timeoutMs: number): Refused {
  const e = err as { name?: string; cause?: { code?: unknown } };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return new TimedOut(`could not download ${what} (no answer within ${timeoutMs / 1000} s)`);
  return new Refused(`could not download ${what} (${shown(typeof e?.cause?.code === "string" ? e.cause.code : String(e?.name ?? "error"))})`);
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

/** One asset of release `tag`, of at most `cap` bytes. GitHub answers a release download with a redirect to its
 *  asset host: that redirect is followed by hand, once, and only to that host over
 *  HTTPS, so a download cannot be steered anywhere else. */
export async function downloadAsset(tag: string, name: string, fetchImpl: typeof fetch = globalThis.fetch, timeoutMs = ASSET_TIMEOUT_MS, cap = ASSET_CAP): Promise<Buffer> {
  const what = `${name} for ${tag}`;
  const signal = AbortSignal.timeout(timeoutMs);
  const get = async (url: string, from: string): Promise<Response> => {
    try {
      return await fetchImpl(url, { redirect: "manual", signal });
    } catch (err) {
      throw failure(`${what}${from}`, err, timeoutMs);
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
    return await readCapped(res, cap, what);
  } catch (err) {
    if (err instanceof Refused) throw err;
    throw failure(`${what}${from}`, err, timeoutMs);
  }
}

/** Outside text on one line: spaces kept, anything else outside shown()'s allowlist a `?`. */
function words(text: string, max: number): string {
  return text.split(" ").map((w) => shown(w, max)).join(" ");
}

/** The first line of a file that is signed by our key, so it is ours to show, on one bounded line. */
export function signedLine(bytes: Buffer): string {
  return words(bytes.subarray(0, 160).toString("latin1").split("\n")[0], 160);
}

/** Which key of `keyPem`, one or several, made `signature` (the asset `sigName`) over
 *  `bytes`, release `tag`'s asset `name`. Throws Refused when none did. Checked over the
 *  bytes as they came, before anything they say is read:
 *
 *  - of the file's `shape`: ManifestRefused, a file tampered with or signed by another key;
 *  - not that file at all (empty, a proxy's HTML, cut short), or an empty signature: plain
 *    Refused, whatever is in the way, naming its size and first bytes.
 *
 *  So an unsigned file is read for its shape, its length and an escaped preview, and
 *  nothing it says is shown as what a release names. */
export function checkSignature(name: string, shape: RegExp, bytes: Buffer, signature: Buffer, keyPem: string | string[], tag: string, sigName = `${name}.sig`): string {
  const signer = [keyPem].flat().find((pem) => {
    try {
      return crypto.verify("sha256", bytes, pem, signature);
    } catch {
      return false; // An unreadable key or signature verifies nothing: refused below.
    }
  });
  if (signer !== undefined) return signer;
  const size = (b: Buffer) => `${b.length} byte${b.length === 1 ? "" : "s"}`;
  if (!shape.test(bytes.toString("latin1"))) {
    const starts = bytes.length === 0 ? "" : `, starts '${words(bytes.subarray(0, PREVIEW).toString("latin1"), PREVIEW)}${bytes.length > PREVIEW ? "..." : ""}'`;
    throw new Refused(`${name} for ${shown(tag)} came back empty or unreadable (${size(bytes)}${starts})`);
  }
  if (signature.length === 0) throw new Refused(`${sigName} for ${shown(tag)} came back empty or unreadable (${size(signature)})`);
  throw new ManifestRefused(`${sigName} does not verify against the installed release signing key`);
}

/** Throws Refused unless `manifest` is signed by `keyPem` (checkSignature) and is exactly
 *  the line naming `tag` at `commit`; signed and not that line is ManifestRefused, naming
 *  what it says. */
export function checkManifest(manifest: Buffer, signature: Buffer, keyPem: string, tag: string, commit: string): void {
  if (!COMMIT_RE.test(commit)) throw new Refused(`'${shown(commit)}' is not a full commit sha, so there is nothing to check the manifest against`);
  checkSignature("release-commit.txt", MANIFEST_SHAPE, manifest, signature, keyPem, tag);
  checkLine(manifest, tag, commit);
}

/** Throws ManifestRefused unless `manifest`, already known to be signed, names `tag` at `commit`. */
function checkLine(manifest: Buffer, tag: string, commit: string): void {
  // Byte for byte the line the release workflow signs: one line, nothing more.
  if (manifest.equals(Buffer.from(`${tag} ${commit}\n`))) return;
  throw new ManifestRefused(`the signed manifest names '${signedLine(manifest)}', not ${shown(tag)} at ${commit}`);
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/** The release signing key of the tree at `rev`, from the checkout in the working
 *  directory. Throws Refused when that tree has none to check `tag` against. */
export function signingKeyAt(rev: string, tag: string): string {
  try {
    return git("show", `${rev}:scripts/kiosk/release-signing.pub.pem`);
  } catch {
    throw new Refused(`the installed tree has no release signing key (scripts/kiosk/release-signing.pub.pem) to check ${tag} against`);
  }
}

const SECOND_KEY = "scripts/kiosk/release-signing-also.pub.pem";

/** The installed tree's optional second key. `{}` when git lists no such file in it. One
 *  that is there and cannot be used is `unusable`, saying why, and never a refusal: the
 *  main key still decides. Only a file of one public key block is a key, so a private
 *  key, or a second block node would silently pass over, is not. */
function secondKey(): { pem?: string; unusable?: string } {
  let pem: string;
  try {
    if (git("ls-tree", "--full-tree", "HEAD", "--", SECOND_KEY) === "") return {};
    pem = git("show", `HEAD:${SECOND_KEY}`);
  } catch {
    return { unusable: "could not be read" };
  }
  try {
    if (/^-----BEGIN PUBLIC KEY-----[^-]+-----END PUBLIC KEY-----\s*$/.test(pem) && crypto.createPublicKey(pem).asymmetricKeyType === "rsa") return { pem };
  } catch {
    // The right shape, and no key inside it.
  }
  return { unusable: "is not one RSA public key" };
}

/** Release `tag` at `commit`, checked from the checkout in the working directory. Throws Refused. */
export async function verifyRelease(tag: string, commit: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<string> {
  if (!TAG_RE.test(tag)) throw new Refused(`${shown(tag)} is not a release tag`);
  if (!COMMIT_RE.test(commit)) throw new Refused(`'${shown(commit)}' is not a full commit sha, so there is nothing to check ${tag} against`);
  const main = signingKeyAt("HEAD", tag);
  const second = secondKey();
  const note = second.unusable ? `; the second release signing key (${SECOND_KEY}) ${second.unusable}, so it was not used` : "";
  try {
    const manifest = await downloadAsset(tag, "release-commit.txt", fetchImpl);
    const signerOf = async (sigName: string) =>
      checkSignature("release-commit.txt", MANIFEST_SHAPE, manifest, await downloadAsset(tag, sigName, fetchImpl), second.pem ? [main, second.pem] : main, tag, sigName);
    const signer = await signerOf("release-commit.txt.sig").catch((refusal: unknown) => {
      // Only for a whole manifest and signature that no key here fits.
      if (!(refusal instanceof ManifestRefused)) throw refusal;
      return signerOf("release-commit.txt.next.sig").catch((err: unknown) => {
        throw err instanceof AssetMissing ? refusal : err;
      });
    });
    checkLine(manifest, tag, commit);
    const fingerprint = crypto.hash("sha256", crypto.createPublicKey(signer).export({ type: "spki", format: "der" })).slice(0, 12);
    return `release-commit.txt is signed by the installed release signing key (${signer === main ? "main" : "also"}, SHA-256 ${fingerprint}) and names ${tag} at ${commit.slice(0, 12)}${note}`;
  } catch (err) {
    if (err instanceof Refused) err.message += note;
    throw err;
  }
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
      checkManifest(fs.readFileSync(manifest), fs.readFileSync(sig), fs.readFileSync(key, "utf8"), tag, commit);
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

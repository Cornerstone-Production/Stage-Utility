// fetch-web-build.ts — the pages a release was built with, for a git install to use instead of building them.
//
//   node --no-warnings scripts/fetch-web-build.ts <tag> <commit> <installed commit>
//       run in the checkout once it has moved to <commit>, by scripts/update.sh and
//       scripts/update.ps1. Downloads the release's web-build.txt, web-build.txt.sig and
//       web-build.tar.gz, checks them, and puts the archive's renderer/ and servicecue/ in
//       build/. <installed commit> is where the checkout was BEFORE it moved: its release
//       signing key is the one the pages are checked with, never the one that came with the
//       release. "none", when it is not known, takes nothing.
//
//   node --no-warnings scripts/fetch-web-build.ts check <web-build.txt> <signature> <public-key> <tag> <commit> <archive>
//       the same checks over files on disk, unpacking nothing: scripts/release-signing-dry-run.sh.
//
// Exit 0 and one line saying what was taken, or exit 1 and one line saying why nothing was.
// Anything else is this script failing. The update scripts build the pages themselves on
// any exit but 0, so nothing here fails an update.
//
// The update script that calls this is the one installed before the move, and this file is
// the one that came with the release. So its arguments and exit statuses do not change.
//
// Plain node runs this, before any install: nothing here imports a package.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { isMain } from "./is-main.ts";
import { shown } from "./update-log-text.ts";
import { checkSignature, COMMIT_RE, downloadAsset, ManifestRefused, Refused, signedLine, signingKeyAt, TAG_RE, TimedOut } from "./verify-release.ts";

const LINE_FILE = "web-build.txt";
const ARCHIVE = "web-build.tar.gz";
const MB = 1024 * 1024;
/** The most the archive may be, as it is downloaded. */
export const ARCHIVE_CAP = 32 * MB;
/** The most it may unpack to, counted as it unpacks. */
export const UNPACKED_CAP = 128 * MB;
/** The most the three downloads may take together. */
export const DOWNLOAD_MS = 60_000;

/** The folders of build/ the archive holds, and all it may hold. */
const FOLDERS = ["renderer", "servicecue"];
/** What a build of the pages always has: an archive without one is not a build. */
const REQUIRED = ["renderer/app.html", "renderer/index.html", "servicecue/deploy.json"];
/** Where the pages are unpacked, and the ones they replace are kept until both are in place. */
const WORK = path.join("build", ".web-build");
/** What a build that could not make the ServiceCue page leaves (scripts/servicecue-bundle.ts). */
const BUNDLE_FAILED = path.join("build", "servicecue.failed");

/** `<tag> <commit> <sha256 of the archive>\n`, any release's (scripts/release-manifest.sh web-build). */
const LINE_SHAPE = new RegExp(`^${TAG_RE.source.slice(1, -1)} ${COMMIT_RE.source.slice(1, -1)} [0-9a-f]{64}\\n$`);

/** The archive hash `line` names, once it is signed by `keyPem` and is exactly the line for
 *  `tag` at `commit`. Throws Refused. */
function signedHash(line: Buffer, signature: Buffer, keyPem: string, tag: string, commit: string): string {
  checkSignature(LINE_FILE, LINE_SHAPE, line, signature, keyPem, tag);
  const text = line.toString("latin1");
  if (!LINE_SHAPE.test(text) || !text.startsWith(`${tag} ${commit} `)) {
    throw new ManifestRefused(`the signed ${LINE_FILE} names '${signedLine(line)}', not ${tag} at ${commit}`);
  }
  return text.slice(-65, -1);
}

/** Throws Refused unless `archive`, the bytes that are then unpacked, hashes to `want`. */
function checkArchive(archive: Buffer, want: string, tag: string): void {
  const got = crypto.createHash("sha256").update(archive).digest("hex");
  if (got !== want) throw new ManifestRefused(`${ARCHIVE} for ${tag} is not the archive its signed ${LINE_FILE} names (SHA-256 ${got.slice(0, 12)}, not ${want.slice(0, 12)})`);
}

/** A name Windows keeps for a device, whatever its extension. */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d) *(\.|$)/i;

/** Why `name` may not be written, or null: the same answer on every platform. */
function badPath(name: string, folder: boolean): string | null {
  const parts = name.split("/");
  if (!/^[\x20-\x7e]+$/.test(name) || /[\\:*?"<>|]/.test(name)) return "which has a character a file name here may not have";
  if (parts.some((p) => p === "" || p === "." || p === "..")) return "which is not a plain relative path";
  if (parts.some((p) => /[. ]$/.test(p) || DEVICE.test(p))) return "which Windows would not write under that name";
  if (!FOLDERS.includes(parts[0]!) || (parts.length === 1 && !folder)) return `which is not under ${FOLDERS.join("/ or ")}/`;
  return null;
}

export interface WebFile {
  /** Relative to build/, with forward slashes. */
  path: string;
  bytes: Buffer;
}

/**
 * The files in the archive: a gzipped ustar tar, as scripts/pack-web-build.sh writes it,
 * and nothing looser. Read whole before anything is written, and refused whole for an entry
 * that is not a plain file or folder under renderer/ or servicecue/, for a name that is
 * there twice (on a disk that ignores case, too), and for a missing page.
 */
export function readWebBuild(archive: Buffer, tag: string, cap = UNPACKED_CAP): WebFile[] {
  const refuse = (why: string): never => {
    throw new Refused(`${ARCHIVE} for ${shown(tag)} ${why}`);
  };
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(archive, { maxOutputLength: cap });
  } catch (err) {
    return refuse((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" ? `unpacks to more than ${cap / MB} MB` : "is not a gzip archive");
  }
  const files: WebFile[] = [];
  /** Every path so far, lower-cased: how it was spelled, and what it is. */
  const seen = new Map<string, { name: string; kind: "file" | "folder" | "implied" }>();
  for (let at = 0; ; ) {
    const header = tar.subarray(at, at + 512);
    if (header.length < 512) return refuse("is cut short"); // here, or in the file before it
    if (header.every((b) => b === 0)) {
      if (!tar.subarray(at).every((b) => b === 0)) return refuse("has something after its end");
      break;
    }
    const field = (from: number, length: number) => header.toString("latin1", from, from + length);
    const text = (from: number, length: number) => field(from, length).replace(/\0[^]*$/, "");
    const octal = (from: number, length: number) => {
      const digits = /^ *([0-7]+)[ \0]*$/.exec(field(from, length));
      return digits ? parseInt(digits[1]!, 8) : refuse("is not a plain ustar archive");
    };
    if (field(257, 8) !== "ustar\x0000") return refuse("is not a plain ustar archive");
    // The checksum is over the header with its own field read as spaces.
    if (header.reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 0x20 : b), 0) !== octal(148, 8)) return refuse("has a damaged header");
    const prefix = text(345, 155);
    const full = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100);
    const type = field(156, 1);
    const folder = type === "5";
    const holds = (why: string) => refuse(`holds '${shown(full, 120)}', ${why}`);
    if (!folder && type !== "0" && type !== "\0") return holds("which is not a plain file or folder");
    const name = folder ? full.replace(/\/$/, "") : full;
    const bad = badPath(name, folder);
    if (bad) return holds(bad);
    const size = octal(124, 12);
    if (folder && size !== 0) return holds("a folder with contents of its own");
    const body = tar.subarray(at + 512, at + 512 + size);
    // Its folders first: each may be named by many entries, but never as a file.
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) {
      const above = parts.slice(0, i).join("/");
      const was = seen.get(above.toLowerCase());
      if (was && (was.kind === "file" || was.name !== above)) return holds("which is there twice");
      if (!was) seen.set(above.toLowerCase(), { name: above, kind: "implied" });
    }
    const was = seen.get(name.toLowerCase());
    if (was && !(folder && was.kind === "implied" && was.name === name)) return holds("which is there twice");
    seen.set(name.toLowerCase(), { name, kind: folder ? "folder" : "file" });
    if (!folder) files.push({ path: name, bytes: body });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  const missing = REQUIRED.filter((name) => !files.some((f) => f.path === name));
  if (missing.length > 0) return refuse(`has no ${missing.join(", ")}`);
  return files;
}

/** Why a file operation failed: the code alone, since its message names a path on this machine. */
const code = (err: unknown): string => shown((err as NodeJS.ErrnoException)?.code ?? "error");

/**
 * Write `files` beside the pages in use, then swap folder by folder with renames, so a page
 * asked for meanwhile finds the old files or the new ones. A folder that cannot be swapped
 * gets its old pages back, and the update builds both: what the caller records as built
 * (build/.built-rev) it removed before this and writes again only at its end, so a run that
 * stops between the two swaps leaves no record, and the next one does the work again.
 */
function putInPlace(files: WebFile[], root: string): void {
  const work = path.join(root, WORK);
  let doing = "unpack the pages";
  try {
    for (const f of files) {
      const to = path.join(work, "new", f.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, f.bytes, { flag: "wx" });
    }
    fs.mkdirSync(path.join(work, "old"));
    for (const name of FOLDERS) {
      doing = `put build/${name} in place`;
      const live = path.join(root, "build", name);
      const old = path.join(work, "old", name);
      const had = fs.existsSync(live);
      if (had) fs.renameSync(live, old);
      try {
        fs.renameSync(path.join(work, "new", name), live);
      } catch (err) {
        if (had) fs.renameSync(old, live);
        throw err;
      }
    }
    // The page is here, so a build that once failed to make it is settled.
    doing = "remove build/servicecue.failed";
    fs.rmSync(path.join(root, BUNDLE_FAILED), { force: true });
  } catch (err) {
    throw new Refused(`could not ${doing} (${code(err)})`);
  }
}

/** Take release `tag`'s pages at `commit` into build/, checked with the key of `installed`.
 *  Returns the line that says so. Throws Refused, with build/ as it was or to be rebuilt. */
export async function fetchWebBuild(
  tag: string,
  commit: string,
  installed: string,
  { root = ".", fetchImpl = globalThis.fetch, downloadMs = DOWNLOAD_MS }: { root?: string; fetchImpl?: typeof fetch; downloadMs?: number } = {},
): Promise<string> {
  const work = path.join(root, WORK);
  /** Remove the folder this works in: "" once it is gone, or what to say when it is not. */
  const clean = (): string => {
    try {
      fs.rmSync(work, { recursive: true, force: true });
      return "";
    } catch (err) {
      return `could not remove ${WORK} (${code(err)})`;
    }
  };
  // What a run that was stopped part way left: its files are not these pages.
  const stale = clean();
  if (stale) throw new Refused(stale);
  if (!TAG_RE.test(tag)) throw new Refused(`${shown(tag)} is not a release tag, so it has no built pages`);
  if (!COMMIT_RE.test(commit)) throw new Refused(`'${shown(commit)}' is not a full commit sha, so there is nothing to check the pages against`);
  if (!COMMIT_RE.test(installed)) throw new Refused("the commit installed before the update is not known, so there is no key to check the pages with");
  // The key of the tree installed before the move. A run that retries a failed update starts
  // with the checkout already on the release, so there it is the release's own key: a release
  // that changed the key is then refused here, and the box builds.
  const keyPem = signingKeyAt(installed, tag);

  const until = performance.now() + downloadMs;
  const get = async (name: string, cap?: number): Promise<Buffer> => {
    try {
      return await downloadAsset(tag, name, fetchImpl, Math.max(1, Math.ceil(until - performance.now())), cap);
    } catch (err) {
      if (!(err instanceof TimedOut)) throw err;
      throw new TimedOut(`could not download ${name} for ${tag} in time (the built pages have ${downloadMs / 1000} s in all)`);
    }
  };
  const line = await get(LINE_FILE);
  const want = signedHash(line, await get(`${LINE_FILE}.sig`), keyPem, tag, commit);
  const archive = await get(ARCHIVE, ARCHIVE_CAP);
  checkArchive(archive, want, tag);
  const files = readWebBuild(archive, tag);
  try {
    putInPlace(files, root);
  } catch (err) {
    clean(); // the update script removes it again before it builds
    throw err;
  }
  // One that stays costs disk alone, and the next run that takes pages clears it.
  const kept = clean();
  return `using the pages ${tag} was built with (${files.length} files): ${LINE_FILE} is signed by the installed release signing key and names ${ARCHIVE}${kept && `; ${kept}`}`;
}

const USAGE = "usage: fetch-web-build.ts <tag> <commit> <installed commit> | check <web-build.txt> <signature> <public-key> <tag> <commit> <archive>";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== (args[0] === "check" ? 7 : 3)) {
    console.error(USAGE);
    process.exit(2);
  }
  try {
    if (args[0] === "check") {
      const [, line, sig, key, tag, commit, file] = args as [string, string, string, string, string, string, string];
      const archive = fs.readFileSync(file);
      checkArchive(archive, signedHash(fs.readFileSync(line), fs.readFileSync(sig), fs.readFileSync(key, "utf8"), tag, commit), tag);
      console.log(`${LINE_FILE} is signed by the given key and names ${tag} at ${commit.slice(0, 12)} and this ${ARCHIVE} (${readWebBuild(archive, tag).length} files)`);
      return;
    }
    console.log(await fetchWebBuild(args[0]!, args[1]!, args[2]!));
  } catch (err) {
    if (err instanceof Refused) {
      console.log(err.message);
      process.exit(1);
    }
    // Not a refusal: a status of its own, so a caller cannot read it as one.
    console.error(err);
    process.exit(3);
  }
}

if (isMain(import.meta.url, process.argv[1])) await main();

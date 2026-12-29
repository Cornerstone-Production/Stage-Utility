// fetch-web-build.ts — the pages a release was built with, for a git install to use instead of building them.
//
//   node --no-warnings scripts/fetch-web-build.ts take <tag> <commit> <installed commit>
//       run in the checkout once it has moved to <commit>. Downloads the release's
//       web-build.txt, web-build.txt.sig and web-build.tar.gz, checks them, and unpacks the
//       archive's renderer/ and servicecue/ into build/.web-build/new, with a stamp naming
//       <tag> and <commit> once the last file is there. The pages in use are not touched.
//       <installed commit> is where the checkout was BEFORE it moved: its release signing key
//       is the one the pages are checked with, never the one that came with the release.
//       "none", when it is not known, takes nothing.
//
//   node --no-warnings scripts/fetch-web-build.ts place <tag> <commit>
//       puts the pages `take` stamped for exactly these in build/, both folders or neither.
//
//   node --no-warnings scripts/fetch-web-build.ts check <web-build.txt> <signature> <public-key> <tag> <commit> <archive>
//       take's checks over files on disk, unpacking nothing: scripts/release-signing-dry-run.sh.
//
//   node --no-warnings scripts/fetch-web-build.ts read <archive>
//       whether an update would accept this archive, its size included, with no signature
//       asked for: scripts/pack-web-build.sh, on the one it has just made.
//
// Exit 0 and one line saying what was done, or exit 1 and one line saying why it was
// refused. 2 is a usage error and 3 this script failing. The update scripts build the pages
// themselves on any exit but 0, so nothing here fails an update.
//
// FROZEN: `take` and `place`, their arguments and what their exit statuses mean, for good.
// scripts/update.sh and scripts/update.ps1 call them, and the update script that runs is the
// one ALREADY INSTALLED, while this file is the one that came with the release. So every
// release from here on is called by scripts of older ones, and a change would make every box
// not yet on it build its pages instead of taking them. Add a new command instead. The same
// goes for what those scripts do with the result: they need one line on stdout, log its first
// line, and remove build/.web-build themselves.
// scripts/fetch-web-build.test.ts holds both.
//
// Plain node runs this, before any install: nothing here imports a package.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";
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
/** Where the pages are unpacked (new/, and the stamp), and the ones they replace are kept
 *  until both are in place (old/). Not in build/renderer, so the server never serves it. */
const WORK = path.join("build", ".web-build");
/** The same, as a line shows it on every platform. */
const WORK_SHOWN = "build/.web-build";
/** Written after the last file of new/: whose pages it holds and how much, so that part of an
 *  unpacking, or one a scanner took a file out of since, is not placed. */
const STAMP = path.join(WORK, "stamp");
/** How long a rename that fails is tried again: a scanner on Windows can hold a new file for
 *  a moment, and giving up costs a whole build. */
export const RENAME_MS = 5_000;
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
export function readWebBuild(archive: Buffer, tag = "", cap = UNPACKED_CAP): WebFile[] {
  const refuse = (why: string): never => {
    throw new Refused(`${ARCHIVE}${tag && ` for ${shown(tag)}`} ${why}`);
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

/** Rename, trying again for a while when it fails (RENAME_MS). Throws the last failure. */
async function rename(from: string, to: string, until: number): Promise<void> {
  for (;;) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (performance.now() >= until) throw err;
      await setTimeout(100);
    }
  }
}

/** Remove the folder this works in: "" once it is gone, or what to say when it is not. */
function clear(root: string): string {
  try {
    fs.rmSync(path.join(root, WORK), { recursive: true, force: true });
    return "";
  } catch (err) {
    return `could not remove ${WORK_SHOWN} (${code(err)})`;
  }
}

/** Put back whichever folder of build/ an earlier `place` took away and could not return:
 *  the copy in old/ is the only one there is, so this comes before anything is cleared. */
async function restore(root: string, renameMs: number): Promise<void> {
  for (const name of FOLDERS) {
    const live = path.join(root, "build", name);
    const old = path.join(root, WORK, "old", name);
    if (fs.existsSync(live) || !fs.existsSync(old)) continue;
    try {
      await rename(old, live, performance.now() + renameMs);
    } catch (err) {
      throw new Refused(`could not put the earlier build/${name} back (${code(err)}); it is kept in ${WORK_SHOWN}/old`);
    }
  }
}

interface Options {
  root?: string;
  fetchImpl?: typeof fetch;
  downloadMs?: number;
  renameMs?: number;
}

/** What new/ is stamped with: the release, and the number of files in new/ and their bytes. */
const stampFor = (tag: string, commit: string, sizes: number[]): string => `${tag} ${commit} ${sizes.length} ${sizes.reduce((sum, n) => sum + n, 0)}\n`;

/** The size of every file in new/ as it is now. */
function unpackedSizes(root: string): number[] {
  const files = fs.readdirSync(path.join(root, WORK, "new"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  return files.map((e) => fs.statSync(path.join(e.parentPath, e.name)).size);
}

/** Download release `tag`'s pages at `commit`, check them with the key of `installed` and
 *  unpack them into build/.web-build/new, stamped. The pages in use stay as they are.
 *  Returns the line that says so. Throws Refused. */
export async function takeWebBuild(
  tag: string,
  commit: string,
  installed: string,
  { root = ".", fetchImpl = globalThis.fetch, downloadMs = DOWNLOAD_MS, renameMs = RENAME_MS }: Options = {},
): Promise<string> {
  await restore(root, renameMs);
  // What an earlier run left: its files are not these pages.
  const stale = clear(root);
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
    for (const f of files) {
      const to = path.join(root, WORK, "new", f.path);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, f.bytes, { flag: "wx" });
    }
    fs.writeFileSync(path.join(root, STAMP), stampFor(tag, commit, files.map((f) => f.bytes.length)), { flag: "wx" });
  } catch (err) {
    clear(root);
    throw new Refused(`could not unpack the pages (${code(err)})`);
  }
  return `checked the pages ${tag} was built with (${files.length} files): ${LINE_FILE} is signed by the installed release signing key and names ${ARCHIVE}`;
}

/**
 * Put the pages `take` unpacked for `tag` at `commit` in build/, each folder by renames, so a
 * page asked for meanwhile finds the old files or the new ones. Both or neither: when one
 * cannot be swapped, both go back to the old pages. What the caller records as built
 * (build/.built-rev) it removed before this and writes again only after, so a run that stops
 * between the two leaves no record, and the next one does the work again. Returns the line
 * that says so. Throws Refused, leaving build/.web-build, whose old/ may then be the only
 * copy of a folder that could not be put back: `take` restores it, and the update script
 * removes it once a build has succeeded.
 */
export async function placeWebBuild(tag: string, commit: string, { root = ".", renameMs = RENAME_MS }: Options = {}): Promise<string> {
  let whole = false;
  try {
    whole = fs.readFileSync(path.join(root, STAMP), "utf8") === stampFor(tag, commit, unpackedSizes(root));
  } catch {
    // Nothing unpacked, or not to its end: refused below, as another release's is.
  }
  if (!whole) throw new Refused(`${WORK_SHOWN} does not hold all the pages of ${shown(tag)} at ${shown(commit)}`);

  const undo: [from: string, to: string][] = [];
  const until = performance.now() + renameMs;
  const move = async (from: string, to: string) => {
    await rename(from, to, until);
    undo.unshift([to, from]);
  };
  let doing = FOLDERS[0]!;
  try {
    fs.mkdirSync(path.join(root, WORK, "old"), { recursive: true });
    for (const name of FOLDERS) {
      doing = name;
      const live = path.join(root, "build", name);
      if (fs.existsSync(live)) await move(live, path.join(root, WORK, "old", name));
      await move(path.join(root, WORK, "new", name), live);
    }
  } catch (err) {
    let kept = "";
    const back = performance.now() + renameMs;
    for (const [from, to] of undo) {
      try {
        await rename(from, to, back);
      } catch (again) {
        kept = `; the earlier pages could not all be put back (${code(again)}) and are kept in ${WORK_SHOWN}/old`;
      }
    }
    throw new Refused(`could not put build/${doing} in place (${code(err)})${kept}`);
  }
  // The page is here, so a build that once failed to make it is settled. The new pages are
  // in, so neither this nor a folder that stays is a reason to build: the line says which.
  let left = "";
  try {
    fs.rmSync(path.join(root, BUNDLE_FAILED), { force: true });
  } catch (err) {
    left = `; could not remove build/servicecue.failed (${code(err)})`;
  }
  const kept = clear(root);
  return `using the pages ${tag} was built with${left}${kept && `; ${kept}`}`;
}

const USAGE = "usage: fetch-web-build.ts take <tag> <commit> <installed commit> | place <tag> <commit> | check <web-build.txt> <signature> <public-key> <tag> <commit> <archive> | read <archive>";

/** Each command, how many arguments it has, and the line it says when it is done. `take` and
 *  `place` are frozen (see the top of this file). */
const COMMANDS = new Map<string, [args: number, run: (args: string[]) => string | Promise<string>]>([
  ["take", [3, ([tag, commit, installed]) => takeWebBuild(tag!, commit!, installed!)]],
  ["place", [2, ([tag, commit]) => placeWebBuild(tag!, commit!)]],
  [
    "check",
    [
      6,
      ([line, sig, key, tag, commit, file]) => {
        const archive = fs.readFileSync(file!);
        checkArchive(archive, signedHash(fs.readFileSync(line!), fs.readFileSync(sig!), fs.readFileSync(key!, "utf8"), tag!, commit!), tag!);
        return `${LINE_FILE} is signed by the given key and names ${tag} at ${commit!.slice(0, 12)} and this ${ARCHIVE} (${readWebBuild(archive, tag).length} files)`;
      },
    ],
  ],
  [
    "read",
    [
      1,
      ([file]) => {
        const archive = fs.readFileSync(file!);
        if (archive.length > ARCHIVE_CAP) throw new Refused(`${ARCHIVE} is larger than ${ARCHIVE_CAP} bytes`);
        return `an update takes this ${ARCHIVE} (${readWebBuild(archive).length} files)`;
      },
    ],
  ],
]);

async function main(): Promise<void> {
  const [name = "", ...args] = process.argv.slice(2);
  const command = COMMANDS.get(name);
  if (!command || args.length !== command[0]) {
    console.error(USAGE);
    process.exit(2);
  }
  try {
    console.log(await command[1](args));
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

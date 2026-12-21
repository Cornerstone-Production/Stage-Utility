// app-paths.ts — User-data directory accessor.
//
// Resolves the directory that persists config, secrets, and the photo cache:
//   $STAGE_UTILITY_DATA  — if set
//   ~/.stage-utility     — default
//
// The value is resolved once on first access and memoised.
//
// Legacy migration: the data dir was renamed across releases
// (~/.stage-monitor → ~/.stage-display → ~/.stage-utility). To make updates
// non-destructive, the first time we resolve a target dir with no settings.json
// we look for an older dir that still holds config and copy it forward. The
// source is left intact, and nothing the target already holds is overwritten.
// A copy that does not finish lands nothing and is tried again at the next start.
// This is what keeps the App ID, secrets, logos, and slot layout from
// disappearing after an update/rename.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { scrub, scrubError } from "./scrub.js";

let _userDataPath: string | null = null;

// Older default dir basenames, most-recent first. Used only for one-time
// auto-migration into the current data dir.
const LEGACY_BASENAMES = ["stage-display", "stage-monitor"];

// A dir "has data" if it holds the primary config file.
function hasData(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, "settings.json"));
  } catch {
    return false;
  }
}

// Candidate legacy dirs to recover from, most-recent first. Looks for siblings
// of the target (same parent, legacy basenames — covers both /var/lib/stage-*
// and ~/.stage-*) plus the home-dir defaults as a fallback.
function legacyCandidates(target: string): string[] {
  const parent = path.dirname(target);
  const dot = path.basename(target).startsWith(".") ? "." : "";
  const home = os.homedir();

  const candidates = [
    ...LEGACY_BASENAMES.map((n) => path.join(parent, dot + n)),
    ...LEGACY_BASENAMES.map((n) => path.join(home, "." + n)),
  ];

  // De-dupe while preserving order, and never offer the target itself.
  return [...new Set(candidates)].filter((c) => c !== target);
}

/** Only usable together: secrets.bin opens with the encryption.key it was saved with. */
const SECRET_PAIR = ["secrets.bin", "encryption.key"];

/** Where a migration copies the legacy dir first, inside the target so the
 *  moves into place are renames on one filesystem. */
const STAGING = ".legacy-migration";
/** Present while a migration has not finished: the next start tries it again,
 *  though the target may by then hold a settings.json of its own. */
const PENDING = ".legacy-migration-pending";

const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** Every path under `dir`, relative to it, a folder before what it holds. */
function walk(dir: string, rel = ""): { rel: string; isDir: boolean }[] {
  const out: { rel: string; isDir: boolean }[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const child = path.join(rel, e.name);
    out.push({ rel: child, isDir: e.isDirectory() });
    if (e.isDirectory()) out.push(...walk(dir, child));
  }
  return out;
}

/**
 * Copy `source` into `target`, never over anything `target` already holds. A file
 * already there is kept and named on a line. secrets.bin and encryption.key move
 * as a pair: when `target` holds either, neither is copied, since the legacy one
 * beside the target's own could not open its partner, and an unreadable
 * secrets.bin refuses every save of a secret.
 *
 * Copied whole into a staging folder first, then moved into place, settings.json
 * last: a copy that fails part-way puts nothing in `target`, and settings.json,
 * which says a dir holds data, lands only once everything else has.
 */
function copyMissing(source: string, target: string): void {
  const staging = path.join(target, STAGING);
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    fs.cpSync(source, staging, { recursive: true, errorOnExist: true, force: false });
    const held = SECRET_PAIR.filter((name) => exists(path.join(target, name)));
    const placed: string[] = [];
    const place = (rel: string) => {
      const dest = path.join(target, rel);
      if (exists(dest)) {
        console.warn(`[app-paths] kept ${scrub(rel)} already in ${scrub(target)}; the one in ${scrub(source)} was not copied over it`);
        return;
      }
      fs.renameSync(path.join(staging, rel), dest);
      placed.push(dest);
    };
    // Folders kept out whole: a file of the target's stands where they would go.
    const skipped: string[] = [];
    for (const { rel, isDir } of walk(staging)) {
      if (rel === "settings.json" || SECRET_PAIR.includes(rel)) continue;
      if (skipped.some((dir) => rel.startsWith(dir + path.sep))) continue;
      const dest = path.join(target, rel);
      // A folder in both is merged, file by file; one only in the source moves whole.
      if (isDir && fs.lstatSync(dest, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (isDir && exists(dest)) {
        console.warn(`[app-paths] kept ${scrub(rel)} already in ${scrub(target)}; the one in ${scrub(source)} was not copied over it`);
        skipped.push(rel);
        continue;
      }
      // Under a folder that moved whole, already in place.
      if (!exists(path.join(staging, rel))) continue;
      place(rel);
    }
    const pair = SECRET_PAIR.filter((name) => exists(path.join(staging, name)));
    if (held.length > 0) {
      for (const rel of pair) {
        if (held.includes(rel)) place(rel);
        else console.warn(`[app-paths] did not copy ${scrub(rel)} from ${scrub(source)}: ${scrub(target)} holds its own ${scrub(held.join(" and "))}, which only works with its own partner`);
      }
    } else {
      const before = placed.length;
      try {
        for (const rel of pair) place(rel);
      } catch (err) {
        // Both or neither: take back the half that landed.
        for (const dest of placed.splice(before)) fs.rmSync(dest, { force: true });
        throw err;
      }
    }
    if (exists(path.join(staging, "settings.json"))) place("settings.json");
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** Every file under `dir`, relative to it, leaving out the migration's own. */
function filesIn(dir: string): string[] {
  if (!exists(dir)) return [];
  return walk(dir)
    .filter((e) => !e.isDir && e.rel !== PENDING && !e.rel.startsWith(STAGING + path.sep))
    .map((e) => e.rel);
}

/** The marker: the source, and the files the target held before the first try. */
function writePending(target: string, source: string, held: string[]): void {
  fs.writeFileSync(path.join(target, PENDING), JSON.stringify({ source, held }));
}

/** The files the target held before the first try; null when the marker cannot say. */
function heldBeforeFirstTry(target: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(target, PENDING), "utf8"));
    const held = (parsed as { held?: unknown } | null)?.held;
    return Array.isArray(held) && held.every((h) => typeof h === "string") ? held : null;
  } catch {
    return null;
  }
}

/**
 * A retry. The start after the failed try ran on an empty data dir, and wrote
 * its own settings.json, slots.json, encryption.key and the rest: each would
 * now keep the legacy one out for good. A file the legacy dir also holds that
 * the target did not hold before the first try is moved aside as
 * `<name>.unused-<ts>`, never deleted, so the legacy one can come in. What the
 * target held before the first try keeps the never-overwrite rule.
 */
function setAsideSinceFirstTry(source: string, target: string): void {
  const before = heldBeforeFirstTry(target);
  if (before === null) {
    console.warn(`[app-paths] the marker of an unfinished migration into ${scrub(target)} cannot be read, so everything the data dir holds is kept`);
    return;
  }
  const stamp = Date.now();
  for (const rel of filesIn(target)) {
    if (before.includes(rel) || !exists(path.join(source, rel))) continue;
    const aside = `${path.join(target, rel)}.unused-${stamp}`;
    fs.renameSync(path.join(target, rel), aside);
    console.warn(`[app-paths] ${scrub(rel)} was made after a migration that did not finish; kept as ${scrub(aside)} so the one in ${scrub(source)} can be copied`);
  }
}

/**
 * Exported for its test; getUserDataPath runs it once, on first access. Returns
 * the failure, having logged it, when the copy did not finish: the next start
 * tries again.
 */
export function migrateLegacyData(target: string): unknown {
  const pending = exists(path.join(target, PENDING));
  if (hasData(target) && !pending) return null; // already populated — nothing to do

  const source = legacyCandidates(target).find(hasData);
  if (!source) {
    if (pending) {
      fs.rmSync(path.join(target, PENDING), { force: true });
      console.warn(`[app-paths] a legacy data-dir migration into ${scrub(target)} did not finish, and no legacy dir holds data any more; not tried again`);
    }
    return null;
  }

  try {
    fs.mkdirSync(target, { recursive: true });
    if (pending) setAsideSinceFirstTry(source, target);
    // Before the copy: a start that dies part-way through is retried too.
    else writePending(target, source, filesIn(target));
    // Copy everything (settings.json, slots.json, secrets.bin, encryption.key,
    // photo cache) the target does not already hold. The encryption key must come
    // along or secrets won't decrypt.
    copyMissing(source, target);
    fs.rmSync(path.join(target, PENDING), { force: true });
    console.log(`[app-paths] recovered config from legacy data dir ${scrub(source)} → ${scrub(target)}`);
    return null;
  } catch (err) {
    console.error(
      `[app-paths] could not migrate legacy data ${scrub(source)} → ${scrub(target)}, so the next start tries again; ` +
        `you may need to copy it manually. Error:`,
      scrubError(err),
    );
    return err;
  }
}

/**
 * A test must never resolve the machine's own data directory: a suite that did
 * once appended updater fixture lines to a developer's real update.log. Under
 * the test runner (NODE_TEST_CONTEXT, which a server a test spawns inherits) the
 * default `~/.stage-utility` is refused, so a test names its own directory
 * (tempDataDir sets STAGE_UTILITY_DATA, and HOME where the code reads `~`).
 *
 * Besides throwing, it fails the file's process: a caller that catches the throw
 * (the update log's "never throws" append) must not turn this back into a pass.
 */
function refuseRealDataDirUnderTest(target: string): void {
  if (!process.env["NODE_TEST_CONTEXT"] || process.env.STAGE_UTILITY_DATA !== undefined) return;
  process.exitCode = 1;
  const msg = `${process.argv[1] ?? "a test"} resolved the real data directory ${target}; call tempDataDir() (main/services/fixtures/temp-data-dir.ts) before importing the code that reads it`;
  console.error(`[app-paths] ${msg}`);
  throw new Error(msg);
}

/** Absolute path to the user-data directory. */
export function getUserDataPath(): string {
  if (!_userDataPath) {
    const target =
      process.env.STAGE_UTILITY_DATA ?? path.join(os.homedir(), ".stage-utility");
    refuseRealDataDirUnderTest(target);
    migrateLegacyData(target);
    _userDataPath = target;
  }
  return _userDataPath;
}

/**
 * `text` with the data-directory path taken out, for anything a LAN client
 * reads: a path inside it reads relative to it ("video-relay/downloads"),
 * the directory itself as "Stage Utility's data folder". A filesystem path
 * reaches only a loopback caller (port-holder.ts's buildVersionPayload) and
 * the server's own log, which keeps the full one.
 */
export function withoutDataDir(text: string, dataDir: string = getUserDataPath()): string {
  let real = dataDir;
  try {
    real = fs.realpathSync(dataDir);
  } catch {
    // Not created yet: nothing can have named its real path either.
  }
  let out = text;
  // The longer first: a real path can hold the configured one (/tmp/x is
  // /private/tmp/x on macOS), and taking that out first cuts the real one in two.
  for (const dir of [...new Set([dataDir, real])].sort((a, b) => b.length - a.length)) {
    out = out.split(dir + path.sep).join("").split(dir + "/").join("").split(dir).join("Stage Utility's data folder");
  }
  return out;
}

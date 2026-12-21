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
// This is what keeps the App ID, secrets, logos, and slot layout from
// disappearing after an update/rename.

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { scrubError } from "./scrub.js";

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

/**
 * Copy `source` into `target`, never over anything `target` already holds. A file
 * already there is kept and named on a line. secrets.bin and encryption.key move
 * as a pair: when `target` holds either, neither is copied, since the legacy one
 * beside the target's own could not open its partner, and an unreadable
 * secrets.bin refuses every save of a secret.
 */
function copyMissing(source: string, target: string): void {
  const held = SECRET_PAIR.filter((name) => fs.existsSync(path.join(target, name)));
  fs.cpSync(source, target, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: (src, dest) => {
      if (src === source) return true;
      const rel = path.relative(source, src);
      if (held.length > 0 && SECRET_PAIR.includes(rel) && !held.includes(rel)) {
        console.warn(`[app-paths] did not copy ${rel} from ${source}: ${target} holds its own ${held.join(" and ")}, which only works with its own partner`);
        return false;
      }
      const there = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (!there) return true;
      // A folder in both is merged, file by file.
      if (there.isDirectory() && fs.lstatSync(src).isDirectory()) return true;
      console.warn(`[app-paths] kept ${rel} already in ${target}; the one in ${source} was not copied over it`);
      return false;
    },
  });
}

/** Exported for its test; getUserDataPath runs it once, on first access. */
export function migrateLegacyData(target: string): void {
  if (hasData(target)) return; // already populated — nothing to do

  const source = legacyCandidates(target).find(hasData);
  if (!source) return;

  try {
    fs.mkdirSync(target, { recursive: true });
    // Copy everything (settings.json, slots.json, secrets.bin, encryption.key,
    // photo cache) the target does not already hold. The encryption key must come
    // along or secrets won't decrypt.
    copyMissing(source, target);
    console.log(`[app-paths] recovered config from legacy data dir ${source} → ${target}`);
  } catch (err) {
    console.error(
      `[app-paths] could not migrate legacy data ${source} → ${target}; ` +
        `you may need to copy it manually. Error:`,
      scrubError(err),
    );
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
  for (const dir of new Set([dataDir, real])) {
    out = out.split(dir + path.sep).join("").split(dir + "/").join("").split(dir).join("Stage Utility's data folder");
  }
  return out;
}

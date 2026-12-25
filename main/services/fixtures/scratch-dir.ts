// scratch-dir.ts — an empty folder for a test, gone when the test is.
//
//   const dir = scratchDir(t);        // this test's
//   const SCRATCH = scratchDir();     // the whole file's
//
// One folder is one call. A second folder is a second call, and one that needs a name of
// its own (a space in it, say) is made inside: `path.join(scratchDir(t), "my app")`.
//
// The path is the REAL one. macOS keeps its temporary folder behind a symlink, and a child
// process, git and process.cwd() all answer with what is behind it, so a test comparing the
// two passed on Linux and failed on a Mac. The name is short, for a unix socket: its whole
// path has about 100 bytes on macOS, and the temporary folder there spends 57 of them.

import { mkdtempSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SuiteContext, TestContext } from "node:test";

/** How long a removal is tried for: a child killed as the test ended may still be writing.
 *  Not rmSync's own maxRetries, which gives up at once on a folder that is filling. */
const TRIES = 20;
const PAUSE_MS = 50;

/** Every folder made, and whose it is. */
const made = new Map<string, string>();

function remove(dir: string): void {
  for (let tried = 1; ; tried++) {
    try {
      return rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      if (tried < TRIES) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
        continue;
      }
      // Said, and the file fails for it. Not thrown: from here a throw reads as a crash of
      // the file, over the failure the test itself may have had. Not console.error, which
      // may be recorded, or cut short by the exit.
      writeSync(2, `scratchDir: could not remove ${dir}, made for ${made.get(dir)}: ${String(err)}\n`);
      process.exitCode = 1;
      made.delete(dir);
      return;
    }
  }
}

// Every folder, a test's own too: something it left running may have put one back.
// On exit, not in after(): those hooks run in the order they were registered, and this
// one's would come before the teardown of whatever writes in the folder.
process.once("exit", () => {
  for (const dir of made.keys()) remove(dir);
});

/**
 * Make a new empty folder and return its real path.
 *
 * With `t`, a test's context or a beforeEach hook's, it is removed when that test ends,
 * after every after() and afterEach() of the test, so a server stopped in one still has
 * its folder (a test that runs out of time loses it first). Without, or with a describe's
 * context, it lasts until the file's process exits; only a killed process leaves it. A
 * folder that cannot be removed is named on stderr and fails the file.
 */
export function scratchDir(t?: TestContext | SuiteContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "su-")));
  made.set(dir, t ? `"${t.name}"` : "the whole file");
  // The signal fires once the test's hooks are done; t.after() would run ahead of theirs.
  t?.signal.addEventListener("abort", () => remove(dir), { once: true });
  return dir;
}

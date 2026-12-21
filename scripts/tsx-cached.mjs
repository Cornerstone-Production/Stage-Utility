// tsx-cached.mjs — loads tsx for `npm test` with its transform cache in this checkout.
//
// tsx keeps the code it compiles in os.tmpdir()/tsx-<uid>, one directory for every
// checkout on the machine, and keys each entry on the file's absolute path as well as
// its content, so a new worktree finds nothing of its own there. Any process that misses
// once then walks the whole directory to expire old entries. With a few dozen worktrees
// that directory holds hundreds of thousands of files, and the walk cost about half a
// CPU-second per test file: on a fresh worktree, a third of a full run.
//
// tsx reads os.tmpdir() once, as it loads, and os.tmpdir() reads TMPDIR on every call.
// So TMPDIR points into node_modules/.cache for the import of tsx alone and is put back
// before any test runs: a test's own temporary files land where they always did.
//
// The cache stays safe to share between two runs at once and to keep across edits: an
// entry's key includes the source it was compiled from, so an edited file is compiled
// afresh, and a half-written entry fails to parse and is compiled afresh too.
//
// A .mjs, not .ts: TypeScript loaded ahead of tsx would turn off tsx's in-thread hooks.

import * as fs from "node:fs";
import * as path from "node:path";

const tmp = process.env["TMPDIR"];
const cacheParent = path.join(import.meta.dirname, "..", "node_modules", ".cache", "tsx");
// tsx 4.23.16 keeps its cache in $TMPDIR/tsx-cache-<uid> and, when $TMPDIR itself is
// missing, turns the cache off without a word; earlier versions created the path.
fs.mkdirSync(cacheParent, { recursive: true });
process.env["TMPDIR"] = cacheParent;
try {
  await import("tsx");
} finally {
  if (tmp === undefined) delete process.env["TMPDIR"];
  else process.env["TMPDIR"] = tmp;
}

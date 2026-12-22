// A cache that cannot be pruned says so, once per run, instead of growing silently.
// A file that vanished between the listing and the delete is not a failure.
//
// The EACCES case is a read-only directory, which root ignores, so it is skipped there.

import assert from "node:assert/strict";
import fsDefault from "node:fs/promises";
import * as fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { pruneCacheDir } from "./cache-prune.js";
import { captureConsole } from "./fixtures/capture-console.js";

const OLD = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
const opts = { label: "test", maxAgeMs: 24 * 60 * 60 * 1000, maxBytes: 1 << 30 };

async function oldFiles(n: number): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "su-prune-"));
  for (let i = 0; i < n; i++) {
    const f = path.join(dir, `f${i}`);
    await fs.writeFile(f, "x");
    await fs.utimes(f, OLD, OLD);
  }
  return dir;
}

describe("pruneCacheDir failures", () => {
  it("logs one line for several files it could not delete, and counts them", { skip: process.getuid?.() === 0 }, async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const dir = await oldFiles(3);
    await fs.chmod(dir, 0o555);
    try {
      const r = await pruneCacheDir(dir, opts);
      assert.equal(r.removed, 0);
      assert.equal(r.failed, 3);
      const said = lines.filter((l) => l.startsWith("[cache-maintenance]"));
      assert.equal(said.length, 1, lines.join("\n"));
      assert.match(said[0]!, /could not prune 3 file\(s\) in the test cache/);
      assert.match(said[0]!, /EACCES/);
    } finally {
      await fs.chmod(dir, 0o755);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("logs a directory that cannot be listed, and nothing for one that is missing", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const dir = await oldFiles(1);
    try {
      const missing = await pruneCacheDir(path.join(dir, "nope"), opts);
      assert.deepEqual(missing, { removed: 0, freedBytes: 0, failed: 0, keptFiles: 0, keptBytes: 0 });
      assert.deepEqual(lines, []);
      // A file where the directory should be: readdir fails with ENOTDIR.
      const notDir = await pruneCacheDir(path.join(dir, "f0"), opts);
      assert.equal(notDir.failed, 1);
      assert.equal(lines.length, 1, lines.join("\n"));
      assert.match(lines[0]!, /^\[cache-maintenance\] could not prune 1 file\(s\) in the test cache/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("says nothing when every file is deleted", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const dir = await oldFiles(2);
    try {
      assert.deepEqual(await pruneCacheDir(dir, opts), { removed: 2, freedBytes: 2, failed: 0, keptFiles: 0, keptBytes: 0 });
      assert.deepEqual(lines, []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not count a file that vanished before it was deleted", async (t) => {
    const lines = captureConsole(t, "log", "warn", "error");
    const dir = await oldFiles(2);
    const real = fs.unlink;
    t.mock.method(fsDefault, "unlink", async (p: string) => {
      await real(p);
      return real(p); // the second delete finds nothing: ENOENT
    });
    syncBuiltinESMExports(); // the namespace cache-prune.ts imports sees the mock
    try {
      const r = await pruneCacheDir(dir, opts);
      assert.equal(r.failed, 0);
      assert.deepEqual(lines, []);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("pruneCacheDir caps", () => {
  it("keeps at most maxFiles, deleting the oldest, and says what is left", async () => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), "su-prune-"));
    try {
      const now = Date.now() / 1000;
      for (let i = 0; i < 5; i++) {
        const f = path.join(dir, `f${i}`);
        await fs.writeFile(f, "xy");
        await fs.utimes(f, now - 100 + i, now - 100 + i); // f0 oldest, f4 newest
      }
      const r = await pruneCacheDir(dir, { ...opts, maxFiles: 2 });
      assert.deepEqual((await fs.readdir(dir)).sort(), ["f3", "f4"]);
      assert.deepEqual(r, { removed: 3, freedBytes: 6, failed: 0, keptFiles: 2, keptBytes: 4 });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

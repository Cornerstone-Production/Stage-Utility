// The two serialisers behind every "one at a time" in the server. Six hand-rolled
// copies of the promise chain were replaced by these; what each copy relied on is
// pinned here: order, the result handed back, and a rejection never wedging the
// queue behind it.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { captureConsoleDuringAsync } from "./fixtures/capture-console.js";
import { KeyedQueue, WriteQueue, atomicWrite, isWriteTempName, stageWrite } from "./write-queue.js";

/** A promise settled from outside, to hold a queue's first job open. */
function gate(): { open: () => void; wait: Promise<void> } {
  let open = (): void => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

describe("WriteQueue", () => {
  test("runs jobs one at a time, in the order queued, and hands back each result", async () => {
    const q = new WriteQueue();
    const log: string[] = [];
    const g = gate();
    const a = q.enqueue(async () => {
      log.push("a start");
      await g.wait;
      log.push("a end");
      return 1;
    });
    const b = q.enqueue(async () => {
      log.push("b start");
      return 2;
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(log, ["a start"], "b must wait for a");
    g.open();
    assert.deepEqual(await Promise.all([a, b]), [1, 2]);
    assert.deepEqual(log, ["a start", "a end", "b start"]);
  });

  test("a job that rejects rejects its own caller, and the next job still runs once", async () => {
    const q = new WriteQueue();
    let ran = 0;
    const bad = q.enqueue(async () => {
      throw new Error("disk full");
    });
    const next = q.enqueue(async () => {
      ran += 1;
      return "ok";
    });
    await assert.rejects(bad, /disk full/);
    assert.equal(await next, "ok");
    assert.equal(ran, 1, "the job after a failure ran once, not zero and not twice");
  });
});

describe("KeyedQueue", () => {
  test("one key runs in order; two keys do not wait for each other", async () => {
    const q = new KeyedQueue();
    const log: string[] = [];
    const g = gate();
    const a1 = q.enqueue("a", async () => {
      log.push("a1 start");
      await g.wait;
      log.push("a1 end");
    });
    const a2 = q.enqueue("a", async () => {
      log.push("a2");
    });
    const b = q.enqueue("b", async () => {
      log.push("b");
    });
    await b;
    assert.deepEqual(log, ["a1 start", "b"], "b ran while a was held, and a2 waited");
    g.open();
    await Promise.all([a1, a2]);
    assert.deepEqual(log, ["a1 start", "b", "a1 end", "a2"]);
  });

  test("a rejection does not stop its key, and goes to its own caller only", async () => {
    const q = new KeyedQueue();
    const bad = q.enqueue("k", async () => {
      throw new Error("boom");
    });
    const next = q.enqueue("k", async () => 7);
    await assert.rejects(bad, /boom/);
    assert.equal(await next, 7);
  });

  test("a key's chain is dropped once it settles, so keys that come and go do not accumulate", async () => {
    const q = new KeyedQueue();
    const g = gate();
    const run = q.enqueue("venue-1", () => g.wait);
    void q.enqueue("venue-2", async () => {});
    assert.equal(q.busy, 2);
    g.open();
    await run;
    await q.idle();
    await new Promise((r) => setImmediate(r));
    assert.equal(q.busy, 0);
  });

  test("a key reused while its first job is still running keeps its chain", async () => {
    const q = new KeyedQueue();
    const g = gate();
    const g2 = gate();
    const first = q.enqueue("k", () => g.wait);
    const second = q.enqueue("k", () => g2.wait);
    g.open();
    await first;
    await new Promise((r) => setImmediate(r));
    assert.equal(q.busy, 1, "the first job's cleanup must not drop the second job's chain");
    g2.open();
    await second;
    await new Promise((r) => setImmediate(r));
    assert.equal(q.busy, 0);
  });

  test("idle waits for every key but the ones excepted", async () => {
    const q = new KeyedQueue();
    const held = gate();
    void q.enqueue("address", () => held.wait);
    let venueDone = false;
    void q.enqueue("venue", async () => {
      venueDone = true;
    });
    await q.idle(["address"]);
    assert.ok(venueDone, "idle() returned before the venue's job finished");
    held.open();
  });
});

describe("atomicWrite", () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const dirP = fs.mkdtemp(path.join(os.tmpdir(), "stage-atomic-write-"));
  after(async () => fs.rm(await dirP, { recursive: true, force: true }));

  type Handle = { sync: () => Promise<void> };
  /** Run `fn` with every fs.open handle's sync() and every rename recorded, in order. `dirSync` replaces a directory handle's sync. */
  async function recording(fn: () => Promise<void>, dirSync?: () => Promise<void>): Promise<string[]> {
    const events: string[] = [];
    const realOpen = fsp.open!;
    const realRename = fsp.rename!;
    fsp.open = async (...args: unknown[]) => {
      const fh = (await realOpen(...args)) as Handle;
      const real = fh.sync.bind(fh);
      const isDir = (await fs.stat(String(args[0]))).isDirectory();
      fh.sync = async () => {
        events.push(`sync ${isDir ? "dir" : path.basename(String(args[0]))}`);
        return isDir && dirSync ? dirSync() : real();
      };
      return fh;
    };
    fsp.rename = async (...args: unknown[]) => {
      events.push(`rename ${path.basename(String(args[1]))}`);
      return realRename(...args);
    };
    syncBuiltinESMExports();
    try {
      await fn();
    } finally {
      fsp.open = realOpen;
      fsp.rename = realRename;
      syncBuiltinESMExports();
    }
    return events;
  }

  test("flushes the data to the card before the rename makes it the file, then flushes the directory", async () => {
    // Without the first sync a power cut can commit the rename before the data:
    // a zero-length store, quarantined as corrupt on the next boot.
    const file = path.join(await dirP, "store.json");
    const events = await recording(() => atomicWrite(file, "{}"));
    const tmp = events[0]?.replace(/^sync /, "") ?? "";
    assert.match(tmp, /^\.store\.json\.\d+\.\d+\.tmp$/, events.join(", "));
    assert.deepEqual(
      events,
      [`sync ${tmp}`, "rename store.json", ...(process.platform === "win32" ? [] : ["sync dir"])],
    );
    assert.equal(await fs.readFile(file, "utf8"), "{}");
  });

  test("a directory flush that fails for another reason (EIO, a failing card) fails the write", { skip: process.platform === "win32" }, async () => {
    // Only a filesystem that does not do directory flushes is shrugged off. EIO
    // is the card failing, and a save that reads as saved on one is the bug.
    const file = path.join(await dirP, "eio.json");
    const eio = async () => {
      throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
    };
    let failure: unknown = null;
    await recording(async () => {
      await atomicWrite(file, "x").catch((err: unknown) => {
        failure = err;
      });
    }, eio);
    assert.match(String(failure), /EIO/);
  });

  test("a directory that refuses a sync does not fail a write that landed, and is said once", { skip: process.platform === "win32" }, async () => {
    // The rename has landed by then: failing the write would have the caller
    // treat as unsaved a file that is already on disk.
    const file = path.join(await dirP, "refused.json");
    const refuse = async () => {
      throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" });
    };
    let lines: string[] = [];
    await recording(async () => {
      lines = await captureConsoleDuringAsync(["warn", "error"], async () => {
        await atomicWrite(file, "one");
        await atomicWrite(file, "two");
      });
    }, refuse);
    assert.equal(await fs.readFile(file, "utf8"), "two");
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0]!, /^\[atomic-write\] .*EINVAL/);
  });
});

test("isWriteTempName recognises the names stageWrite makes and not a neighbour", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "su-wtn-"));
  try {
    const staged = await stageWrite(path.join(dir, "manifest.json"), "{}");
    const [name] = await fs.readdir(dir);
    assert.match(name!, /^\.manifest\.json\.\d+\.\d+\.tmp$/);
    assert.equal(isWriteTempName(name!), true);
    await staged.discard();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  for (const other of ["manifest.json", "spl.csv", "a.tmp", ".hidden", ".x.tmp", ".x.1.tmp", "x.1.2.tmp", ".manifest.json.held"]) {
    assert.equal(isWriteTempName(other), false, other);
  }
});

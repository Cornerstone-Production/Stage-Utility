// Tests for the JSON store that every persisted setting sits on.
//
// This is the highest-consequence pure-ish module in the app: it holds settings,
// slot layouts, patch sheets, and recorded service history. The three properties
// that matter are (1) a concurrent read-modify-write never loses an update,
// (2) an interrupted write never leaves a half-file, and (3) a corrupt file is
// preserved rather than silently replaced by defaults.

import assert from "node:assert/strict";
import { test, describe, after } from "node:test";
import * as fs from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

// Point the store at a scratch dir BEFORE importing it — getUserDataPath()
// memoises on first access, so this cannot be changed later in the process.
//
// TMP itself exists (mkdtemp), but the data dir is a NOT-yet-created path beneath
// it, so every write here also exercises the recursive mkdir. HOME is pinned into
// the scratch dir as well: app-paths scans ~/.stage-display and ~/.stage-monitor
// for legacy config to migrate forward, and a developer's real home dir would
// otherwise leak into the tests.
const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "stage-utility-datastore-"));
const DATA_DIR = path.join(TMP, "nested", "deeper");
process.env.STAGE_UTILITY_DATA = DATA_DIR;
process.env.HOME = path.join(TMP, "home");

const { DataStore } = await import("./data-store.js");
const { enospc } = await import("./fixtures/tear-writes.js");

after(async () => {
  await fs.rm(TMP, { recursive: true, force: true });
});

interface Doc {
  count: number;
  items: string[];
}
const DEFAULTS: Doc = { count: 0, items: [] };

let n = 0;
/** A store backed by a filename unique to the calling test. */
function freshStore() {
  const name = `store-${n++}.json`;
  return { store: new DataStore<Doc>(name, DEFAULTS, "runtime"), file: path.join(DATA_DIR, name) };
}

describe("DataStore", () => {
  test("returns defaults when the file does not exist yet", async () => {
    const { store } = freshStore();
    assert.deepEqual(await store.load(), DEFAULTS);
  });

  test("saves and reads back through a fresh instance", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 7, items: ["a"] });

    const reread = new DataStore<Doc>(path.basename(file), DEFAULTS, "runtime");
    assert.deepEqual(await reread.load(), { count: 7, items: ["a"] });
  });

  test("writes valid, pretty-printed JSON to disk", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 1, items: ["x"] });
    const raw = await fs.readFile(file, "utf8");
    assert.deepEqual(JSON.parse(raw), { count: 1, items: ["x"] });
    assert.ok(raw.includes("\n"), "expected indented JSON for hand-editability");
  });

  test("leaves no .tmp file behind after a write", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 1, items: [] });
    await assert.rejects(fs.access(`${file}.tmp`), "the temp file must be renamed away, not left on disk");
  });

  test("update applies a read-modify-write", async () => {
    const { store } = freshStore();
    await store.save({ count: 1, items: [] });
    const next = await store.update((c) => ({ ...c, count: c.count + 1 }));
    assert.equal(next.count, 2);
    assert.equal((await store.load()).count, 2);
  });

  // The reason update() exists instead of load()+save() at each call site.
  test("concurrent updates do not lose writes", async () => {
    const { store } = freshStore();
    await store.save({ count: 0, items: [] });

    await Promise.all(Array.from({ length: 50 }, () => store.update((c) => ({ ...c, count: c.count + 1 }))));

    assert.equal((await store.load()).count, 50, "a lost update means a dropped setting in production");
  });

  test("concurrent appends all survive", async () => {
    const { store } = freshStore();
    await store.save({ count: 0, items: [] });

    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.update((c) => ({ ...c, items: [...c.items, `item-${i}`] }))),
    );

    const { items } = await store.load();
    assert.equal(items.length, 20);
    assert.equal(new Set(items).size, 20, "every concurrent append must be distinct and present");
  });

  // A store's first read is not on the write queue, so a save can land while the
  // read is still in flight. The read used to finish by installing the bytes it
  // had read — older than the save — as the cache, and the store served that
  // stale copy from then on. The NEXT save, built on it, erased the first from
  // disk as well. Found when a baptism session saved while the round-trip
  // harness first read the store vanished from both.
  test("a save that lands during the store's first read is not undone by it", async () => {
    for (let i = 0; i < 10; i++) {
      const { store, file } = freshStore();
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(file, JSON.stringify({ count: 1, items: ["old"] }), "utf8");

      const read = store.load(); // the first read, still in flight when...
      const write = store.save({ count: 2, items: ["saved"] }); // ...this lands
      await Promise.all([read, write]);

      assert.deepEqual(
        await store.load(),
        { count: 2, items: ["saved"] },
        "the store serves the save, not the bytes its first read began with",
      );
      await store.update((c) => ({ ...c, count: c.count + 1 }));
      assert.deepEqual(
        JSON.parse(await fs.readFile(file, "utf8")),
        { count: 3, items: ["saved"] },
        "the next save builds on the first, rather than erasing it from disk",
      );
    }
  });

  test("a failed write does not wedge the queue for later writers", async () => {
    const { store } = freshStore();
    await store.save({ count: 0, items: [] });

    await assert.rejects(store.update(() => {
      throw new Error("mutator blew up");
    }));

    // The chain must still accept work after a rejection.
    const next = await store.update((c) => ({ ...c, count: c.count + 1 }));
    assert.equal(next.count, 1);
  });

  test("a corrupt file is quarantined, not silently overwritten", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 42, items: ["precious"] });

    // Simulate a truncated write from a crash, and drop the memo so we re-read.
    await fs.writeFile(file, '{"count": 42, "items": ["prec', "utf8");
    const reread = new DataStore<Doc>(path.basename(file), DEFAULTS, "runtime");

    assert.deepEqual(await reread.load(), DEFAULTS, "load must not throw on corruption");

    const backups = (await fs.readdir(DATA_DIR)).filter(
      (f) => f.startsWith(`${path.basename(file)}.corrupt-`),
    );
    assert.equal(backups.length, 1, "the corrupt bytes must be preserved for recovery");
    assert.ok(
      (await fs.readFile(path.join(DATA_DIR, backups[0]), "utf8")).includes("prec"),
      "the backup must contain the original bytes, not the defaults",
    );
  });

  // The one reader of the name the store sets a corrupt copy aside under: what a store
  // moved aside is what it lists, and nothing of another store's (a name it is a prefix of).
  test("setAsideCopies lists the copies a store set aside, sorted, and no other store's", async () => {
    const { store, file } = freshStore();
    const name = path.basename(file);
    const { setAsideCopies } = await import("./data-store.js");
    assert.deepEqual(await setAsideCopies(name), []);
    await fs.writeFile(file, "{not json", "utf8");
    const real = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await store.load(), DEFAULTS);
    } finally {
      console.error = real;
    }
    await fs.writeFile(path.join(DATA_DIR, `${name}.corrupt-1`), "{", "utf8");
    await fs.writeFile(path.join(DATA_DIR, `${name}2.corrupt-1`), "{", "utf8");
    const copies = await setAsideCopies(name);
    assert.equal(copies.length, 2, JSON.stringify(copies));
    assert.equal(copies[0], `${name}.corrupt-1`);
    assert.match(copies[1], new RegExp(`^${name.replace(".", "\\.")}\\.corrupt-\\d+$`), "the copy load() set aside is not listed");
  });

  test(
    "a corrupt file that cannot be moved aside says so, not that it was backed up",
    { skip: process.getuid?.() === 0 && "mode bits do not stop root" },
    async () => {
      const { store, file } = freshStore();
      await store.save({ count: 7, items: ["kept"] });
      await fs.writeFile(file, '{"count": 7, "ite', "utf8");
      const reread = new DataStore<Doc>(path.basename(file), DEFAULTS, "runtime");
      const said: string[] = [];
      const real = console.error;
      console.error = (...args: unknown[]) => void said.push(String(args[0]));
      await fs.chmod(DATA_DIR, 0o555);
      try {
        assert.deepEqual(await reread.load(), DEFAULTS);
      } finally {
        await fs.chmod(DATA_DIR, 0o755);
        console.error = real;
      }
      assert.equal(reread.loadedFromCorrupt, true);
      const line = said.find((l) => l.includes("could not be parsed")) ?? "";
      assert.match(line, /could not be moved aside/);
      assert.doesNotMatch(line, /Backed up/);
      await fs.rm(file, { force: true });
    },
  );

  // Only a missing file means "first run". Anything else is data that is there
  // and could not be read: served as the defaults so the server keeps running,
  // but flagged, never cached, and never saved over by this process.
  test("a path that exists but cannot be read is flagged, and its defaults are not cached", async () => {
    const { store, file } = freshStore();
    // A directory where the file should be: EISDIR, and unlike chmod it holds
    // for root too, so this runs on any CI box.
    await fs.mkdir(file, { recursive: true });

    assert.deepEqual(await store.load(), DEFAULTS);
    assert.equal(store.unreadable()?.code, "EISDIR", "an unreadable file read as a first run");
    // Not cached: the next read tries the disk again.
    await fs.rm(file, { recursive: true });
    await fs.writeFile(file, JSON.stringify({ count: 5, items: [] }), "utf8");
    assert.deepEqual(await store.load(), { count: 5, items: [] }, "the defaults were cached for an unreadable file");
    assert.equal(store.unreadable(), null);
  });

  test(
    "after a failed read, saves are refused until a restart and the file is left as it was",
    // Root reads a mode-000 file regardless, so there is nothing to test there.
    { skip: process.getuid?.() === 0 && "running as root, which can read a mode-000 file" },
    async () => {
      const { store, file } = freshStore();
      const precious = JSON.stringify({ count: 42, items: ["precious"] });
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(file, precious, "utf8");
      await fs.chmod(file, 0o000);
      try {
        assert.deepEqual(await store.load(), DEFAULTS);
        assert.equal(store.unreadable()?.code, "EACCES");
        // atomicWrite renames over the file, which needs only the directory to be
        // writable, so without the refusal this would replace it with defaults.
        await assert.rejects(store.save(DEFAULTS), { name: "StoreReadError", code: "EACCES" });
        await assert.rejects(store.update((d) => ({ ...d, count: 1 })), { name: "StoreReadError" });
      } finally {
        await fs.chmod(file, 0o600);
      }
      assert.equal(await fs.readFile(file, "utf8"), precious, "the file must not have been replaced");

      // Readable again: the next read serves the real data, but saves stay
      // refused for this process. What it built from the defaults is still
      // in memory, and saved whole it would replace the file.
      assert.deepEqual(await store.load(), { count: 42, items: ["precious"] });
      assert.equal(store.unreadable(), null);
      await assert.rejects(store.save(DEFAULTS), { name: "StoreReadError" });
      assert.equal(await fs.readFile(file, "utf8"), precious);

      // A restart, which is a fresh store, saves again.
      const restarted = new DataStore<Doc>(path.basename(file), DEFAULTS, "runtime");
      await restarted.load();
      await restarted.save({ count: 43, items: [] });
      assert.equal((JSON.parse(await fs.readFile(file, "utf8")) as Doc).count, 43);
    },
  );

  test("reload discards the in-memory cache and re-reads from disk", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 1, items: [] });

    // An out-of-band writer (another process) changes the file.
    await fs.writeFile(file, JSON.stringify({ count: 99, items: ["external"] }), "utf8");

    assert.equal((await store.load()).count, 1, "load should still serve the cache");
    assert.equal((await store.reload()).count, 99, "reload should see the external write");
  });

  test("the data directory is created on demand", async () => {
    // DATA_DIR is two levels below the scratch root and was never created by the
    // test, so the stores above only worked because the store mkdir -p's it.
    const st = await fs.stat(DATA_DIR);
    assert.ok(st.isDirectory(), "the store must create its data dir recursively");
  });
});

// A save racing the store's first read, on each path load() can take. The test
// above lets the race happen naturally, which reaches only the parse path; these
// hold one of the store's own fs calls open at the moment that matters, so each
// window is hit every run rather than by luck.
//
// data-store.ts imports `node:fs/promises` as an ES namespace, which Node re-reads
// from the builtin's CommonJS object only on syncBuiltinESMExports(). Replacing a
// method on that object and syncing is how a test reaches inside the store.
describe("a save racing the store's first read, on every path load() takes", () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as Record<string, (...args: unknown[]) => Promise<unknown>>;

  function opened() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    return { promise, open };
  }

  /**
   * Hold the first fs[method] call that `matches`. `after: true` holds it once
   * the real call has finished, so the store is parked between its disk access
   * and the code after it; `after: false` holds it before the call runs.
   * `reached` resolves when the call is being held.
   */
  function hold(method: "readFile" | "rename", matches: (args: unknown[]) => boolean, opts: { after: boolean }) {
    const real = fsp[method]!;
    const reached = opened();
    const gate = opened();
    let taken = false;
    fsp[method] = async (...args: unknown[]) => {
      if (taken || !matches(args)) return real(...args);
      taken = true;
      if (!opts.after) {
        reached.open();
        await gate.promise;
        return real(...args);
      }
      let result: unknown;
      let failure: unknown = null;
      try {
        result = await real(...args);
      } catch (err) {
        failure = err;
      }
      reached.open();
      await gate.promise;
      if (failure) throw failure;
      return result;
    };
    syncBuiltinESMExports();
    return {
      reached: reached.promise,
      release: () => gate.open(),
      restore: () => {
        fsp[method] = real;
        syncBuiltinESMExports();
      },
    };
  }

  const SAVED: Doc = { count: 2, items: ["saved"] };

  /** After the race: the store serves the save, and the next save builds on it. */
  async function assertSaveSurvives(store: InstanceType<typeof DataStore<Doc>>, file: string) {
    assert.deepEqual(await store.load(), SAVED, "the store serves the save, not what its first read found");
    // Read BEFORE the second save below, which recreates the file regardless —
    // checking only after it would stay green even if the race had quarantined
    // the save's own file and left disk with nothing at `file`.
    assert.deepEqual(
      JSON.parse(await fs.readFile(file, "utf8")),
      SAVED,
      "the save is still on disk, not moved aside by the race",
    );
    await store.update((c) => ({ ...c, count: c.count + 1 }));
    assert.deepEqual(
      JSON.parse(await fs.readFile(file, "utf8")),
      { count: 3, items: ["saved"] },
      "the next save builds on the first, rather than erasing it from disk",
    );
  }

  test("no file yet: the first read's ENOENT does not install defaults over the save", async () => {
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    const read = hold("readFile", (a) => a[0] === file, { after: true });
    try {
      const first = store.load();
      await read.reached; // the read has failed ENOENT and is parked there
      await store.save(SAVED);
      read.release();
      await first;
    } finally {
      read.restore();
    }
    await assertSaveSurvives(store, file);
  });

  test("a corrupt file: a save that replaced it during the read is not quarantined as corrupt", async () => {
    // Main quarantined the SAVE here: the read found the corrupt bytes, the save
    // renamed a good file over them, and the parse failure then moved that good
    // file aside and served defaults.
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, '{"count": 42, "items": ["prec', "utf8");
    const read = hold("readFile", (a) => a[0] === file, { after: true });
    try {
      const first = store.load();
      await read.reached; // the corrupt bytes are read, and the read is parked
      await store.save(SAVED);
      read.release();
      await first;
    } finally {
      read.restore();
    }
    // Read tolerantly: a file renamed aside is the defect, and should fail as this
    // assertion rather than as an ENOENT thrown before it.
    const onDisk = await fs.readFile(file, "utf8").catch(() => null);
    assert.deepEqual(
      onDisk === null ? null : JSON.parse(onDisk),
      SAVED,
      "the save's file is still in place — not renamed aside as corrupt",
    );
    await assertSaveSurvives(store, file);
  });

  test("a corrupt file: a save landing during the quarantine rename is not overwritten by defaults", async () => {
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, '{"count": 42, "items": ["prec', "utf8");
    const quarantine = hold("rename", (a) => String(a[1]).includes(".corrupt-"), { after: false });
    try {
      const first = store.load();
      await quarantine.reached; // the parse failed; the rename aside is held
      await store.save(SAVED);
      quarantine.release();
      await first;
    } finally {
      quarantine.restore();
    }
    await assertSaveSurvives(store, file);
  });

  test("a corrupt file: a save whose file lands, but is not yet served, before the quarantine rename is put back", async () => {
    // The quarantine rename moves aside whatever is at the path when it runs. A
    // save whose own rename landed first is what it moves, and the store learns
    // of the save only once it is served, after its directory flush: the check
    // for "a save landed during the rename" has to count the write, not the cache.
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, '{"count": 42, "items": ["prec', "utf8");
    const quarantine = hold("rename", (a) => String(a[1]).includes(".corrupt-"), { after: false });
    const landed = hold("rename", (a) => a[1] === file && String(a[0]).endsWith(".tmp"), { after: true });
    try {
      const first = store.load();
      await quarantine.reached; // the parse failed; the rename aside is held
      const saving = store.save(SAVED);
      await landed.reached; // the save's file is in place, and it is not yet served
      quarantine.release(); // which moves the save's file aside
      landed.release();
      await Promise.all([first, saving]);
    } finally {
      landed.restore();
      quarantine.restore();
    }
    await assertSaveSurvives(store, file);
  });

  test("a corrupt file: a save already under way when the read finds it corrupt, served before the quarantine rename, is put back", async () => {
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, '{"count": 42, "items": ["prec', "utf8");
    const pending = hold("rename", (a) => a[1] === file && String(a[0]).endsWith(".tmp"), { after: false });
    let quarantine: ReturnType<typeof hold> | null = null;
    try {
      const saving = store.save(SAVED);
      await pending.reached; // the save is under way, its file not yet in place
      quarantine = hold("rename", (a) => String(a[1]).includes(".corrupt-"), { after: false });
      const first = store.load(); // reads the corrupt bytes, installs the defaults
      await quarantine.reached;
      pending.release();
      await saving; // landed and served, all before the rename aside runs
      quarantine.release(); // which moves the save's file aside
      await first;
    } finally {
      quarantine?.restore();
      pending.restore();
    }
    await assertSaveSurvives(store, file);
  });

  test("reload() during the quarantine rename does not make the first load resolve null", async () => {
    // reload() empties the cache while the first load waits on its rename; that
    // load then finished by returning the emptied cache — null, from a method
    // typed never to return it.
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, '{"count": 42, "items": ["prec', "utf8");
    const quarantine = hold("rename", (a) => String(a[1]).includes(".corrupt-"), { after: false });
    let reread: ReturnType<typeof hold> | null = null;
    try {
      const first = store.load();
      await quarantine.reached;
      reread = hold("readFile", (a) => a[0] === file, { after: true });
      const reloading = store.reload();
      await reread.reached; // reload() has emptied the cache and is mid-read
      quarantine.release();
      const resolved = await first;
      reread.release();
      await reloading;
      assert.deepEqual(resolved, DEFAULTS, "a corrupt file's first load resolves to the defaults, never null");
    } finally {
      quarantine.restore();
      reread?.restore();
    }
  });
});

// The cache is what every reader, route and SSE snapshot serves, so it may only
// ever hold what is on disk. These hold the store's own write at its rename (the
// moment it lands) to look at the store from outside while a save is in flight.
describe("the cache holds only what has landed on disk", () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as Record<string, (...args: unknown[]) => Promise<unknown>>;

  /** Hold the store's next write to `file` just before its rename lands it. Released, it lands, or with `fail` it rejects ENOSPC instead. */
  function holdWrite(file: string) {
    const real = fsp.rename!;
    let reached!: () => void;
    const reachedP = new Promise<void>((r) => (reached = r));
    let release!: (fail: boolean) => void;
    const gate = new Promise<boolean>((r) => (release = r));
    let taken = false;
    fsp.rename = async (...args: unknown[]) => {
      if (taken || args[1] !== file || !String(args[0]).endsWith(".tmp")) return real(...args);
      taken = true;
      reached();
      if (await gate) throw enospc();
      return real(...args);
    };
    syncBuiltinESMExports();
    return {
      reached: reachedP,
      land: () => release(false),
      fail: () => release(true),
      restore: () => {
        fsp.rename = real;
        syncBuiltinESMExports();
      },
    };
  }

  const OLD: Doc = { count: 1, items: ["old"] };
  const NEW: Doc = { count: 2, items: ["new"] };

  test("reload() after a restore rewrote the file returns what the restore wrote, though an older read finishes first", async () => {
    // A first read parked on the pre-restore bytes; the restore rewrites the
    // file; reload() reads the new one. The older read finishing first must not
    // install its bytes, or reload() answers with what the restore replaced.
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, JSON.stringify(OLD), "utf8");
    const realRead = fsp.readFile!;
    const parked: { reached: Promise<void>; release: () => void }[] = [];
    const gates: { open: () => void; wait: Promise<void>; reached: () => void }[] = [];
    for (let i = 0; i < 2; i++) {
      let open!: () => void;
      let reached!: () => void;
      const wait = new Promise<void>((r) => (open = r));
      const reachedP = new Promise<void>((r) => (reached = r));
      gates.push({ open, wait, reached });
      parked.push({ reached: reachedP, release: open });
    }
    let calls = 0;
    fsp.readFile = async (...args: unknown[]) => {
      if (args[0] !== file || calls >= gates.length) return realRead(...args);
      const gate = gates[calls++]!;
      const bytes = await realRead(...args);
      gate.reached();
      await gate.wait;
      return bytes;
    };
    syncBuiltinESMExports();
    try {
      const first = store.load();
      await parked[0]!.reached; // holds the pre-restore bytes
      await fs.writeFile(file, JSON.stringify(NEW), "utf8"); // the restore
      const reloading = store.reload();
      await parked[1]!.reached; // holds the restored bytes
      parked[0]!.release(); // the older read finishes first
      await first;
      parked[1]!.release();
      assert.deepEqual(await reloading, NEW, "reload() answered with the bytes the restore replaced");
    } finally {
      fsp.readFile = realRead;
      syncBuiltinESMExports();
    }
    assert.deepEqual(await store.load(), NEW);
  });

  test("reload() waits for a write in flight, so it never lands in the middle of one", async () => {
    const { store, file } = freshStore();
    await store.save(OLD);
    const write = holdWrite(file);
    try {
      const saving = store.save(NEW);
      await write.reached;
      const reloading = store.reload();
      await new Promise((r) => setImmediate(r));
      write.land();
      await saving;
      assert.deepEqual(await reloading, NEW, "reload() read the file while the save was still on its way");
    } finally {
      write.restore();
    }
  });

  test("save() keeps a copy: editing the object it was handed afterwards changes nothing the store serves or writes", async () => {
    const { store, file } = freshStore();
    const mine: Doc = { count: 1, items: ["saved"] };
    await store.save(mine);
    mine.items.push("edited after");
    assert.deepEqual(await store.load(), { count: 1, items: ["saved"] });
    await store.update((c) => ({ ...c, count: 2 }));
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { count: 2, items: ["saved"] });
  });

  test("load() hands out a copy: editing what it returned changes nothing the store serves or saves", async () => {
    const { store, file } = freshStore();
    await store.save(OLD);
    (await store.load()).items.push("edited");
    assert.deepEqual(await store.load(), OLD);
    await store.update((c) => c); // nothing changed, so nothing written
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), OLD);
  });

  test("a reload() while a save is in flight does not let the next update erase that save", async () => {
    // The cache was set before the write landed; reload() emptied it mid-write,
    // re-read the old bytes, and nothing put the save back once it landed. The
    // next update() built on the old value and wrote it over the save.
    const { store, file } = freshStore();
    await store.save(OLD);
    const write = holdWrite(file);
    try {
      const saving = store.save(NEW);
      await write.reached;
      const reloading = store.reload();
      write.land();
      await Promise.all([saving, reloading]);
    } finally {
      write.restore();
    }
    assert.deepEqual(await store.load(), NEW, "the landed save is what the store serves");
    await store.update((c) => ({ ...c, count: c.count + 1 }));
    assert.deepEqual(
      JSON.parse(await fs.readFile(file, "utf8")),
      { count: 3, items: ["new"] },
      "the next update builds on the save rather than erasing it",
    );
  });

  test("a first read parked on the old bytes, then a landed save, then reload(): the save is still served", async () => {
    // reload() empties the cache, which is also what a first read checks to learn
    // that nothing newer landed while it waited on the disk.
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, JSON.stringify(OLD), "utf8");
    const realRead = fsp.readFile!;
    let parked!: () => void;
    const parkedP = new Promise<void>((r) => (parked = r));
    let go!: () => void;
    const goP = new Promise<void>((r) => (go = r));
    let taken = false;
    fsp.readFile = async (...args: unknown[]) => {
      if (taken || args[0] !== file) return realRead(...args);
      taken = true;
      const bytes = await realRead(...args);
      parked();
      await goP;
      return bytes;
    };
    syncBuiltinESMExports();
    try {
      const first = store.load();
      await parkedP; // holds OLD's bytes
      await store.save(NEW);
      const reloading = store.reload(); // its own read is not parked: it reads NEW
      go();
      await Promise.all([first, reloading]);
    } finally {
      fsp.readFile = realRead;
      syncBuiltinESMExports();
    }
    assert.deepEqual(await store.load(), NEW, "the old bytes the first read held are not installed over the save");
  });

  for (const via of ["save", "update"] as const) {
    test(`a reader while a ${via}() is in flight sees the old value, and still sees it when the write fails`, async () => {
      const { store, file } = freshStore();
      await store.save(OLD);
      const write = holdWrite(file);
      try {
        const writing = via === "save" ? store.save(NEW) : store.update((c) => ({ ...c, ...NEW }));
        await write.reached;
        assert.deepEqual(await store.load(), OLD, "an edit that has not landed is not served");
        write.fail();
        await assert.rejects(writing, /ENOSPC/);
      } finally {
        write.restore();
      }
      assert.deepEqual(await store.load(), OLD, "a failed write leaves the landed value");
    });
  }

  test("a save's listeners are told what the store held before it, even when a read installed the new file first", async () => {
    // The file is in place at the rename, before the save is served. A first
    // read that reaches the disk in that gap installs the new bytes; the listener
    // must still get what the store held when the save began as `previous`, or a
    // check comparing the two (button-ownership's orphan scan) sees no change.
    const { store, file } = freshStore();
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(file, JSON.stringify(OLD), "utf8");
    const told: [Doc | null, Doc][] = [];
    store.onSaved((previous, next) => told.push([previous, next]));
    const realRead = fsp.readFile!;
    const realRename = fsp.rename!;
    let readReached!: () => void;
    const readReachedP = new Promise<void>((r) => (readReached = r));
    let readGo!: () => void;
    const readGoP = new Promise<void>((r) => (readGo = r));
    let renamed!: () => void;
    const renamedP = new Promise<void>((r) => (renamed = r));
    let landGo!: () => void;
    const landGoP = new Promise<void>((r) => (landGo = r));
    fsp.readFile = async (...args: unknown[]) => {
      if (args[0] !== file) return realRead(...args);
      readReached();
      await readGoP; // parked BEFORE reading
      return realRead(...args);
    };
    fsp.rename = async (...args: unknown[]) => {
      await realRename(...args);
      if (args[1] !== file) return;
      renamed();
      await landGoP; // the file is in place; the save is not yet served
    };
    syncBuiltinESMExports();
    try {
      const first = store.load();
      await readReachedP;
      const saving = store.save(NEW);
      await renamedP;
      readGo(); // reads the saved bytes and installs them
      assert.deepEqual(await first, NEW, "precondition: the first read found the landed file");
      landGo();
      await saving;
    } finally {
      fsp.readFile = realRead;
      fsp.rename = realRename;
      syncBuiltinESMExports();
    }
    assert.deepEqual(told, [[null, NEW]]);
  });

  test("two updates queued while a write is held both land, in order", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 0, items: [] });
    const write = holdWrite(file);
    try {
      const a = store.update((c) => ({ ...c, count: c.count + 1, items: [...c.items, "a"] }));
      await write.reached;
      const b = store.update((c) => ({ ...c, count: c.count + 1, items: [...c.items, "b"] }));
      write.land();
      await Promise.all([a, b]);
    } finally {
      write.restore();
    }
    const want = { count: 2, items: ["a", "b"] };
    assert.deepEqual(await store.load(), want);
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), want);
  });

  test("a mutator that edits in place and returns the same object is written", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 0, items: [] });
    const returned = await store.update((c) => {
      c.items.push("edited");
      c.count = 7;
      return c;
    });
    const want = { count: 7, items: ["edited"] };
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), want, "an in-place edit reaches the disk");
    assert.deepEqual(returned, want);
    assert.deepEqual(await store.load(), want);
  });

  test("an in-place edit whose write fails is not served", async () => {
    const { store, file } = freshStore();
    await store.save(OLD);
    const write = holdWrite(file);
    try {
      const writing = store.update((c) => {
        c.items.push("unsaved");
        return c;
      });
      // Raced with the update settling, which it does without a write when an
      // in-place edit goes unnoticed, so that case fails below instead of hanging.
      await Promise.race([write.reached, writing.catch(() => {})]);
      write.fail();
      await assert.rejects(writing, /ENOSPC/);
    } finally {
      write.restore();
    }
    assert.deepEqual(await store.load(), OLD, "the cache was not edited behind the write");
  });
});

describe("update() skips the write when the mutator changed nothing", () => {
  // The kiosk device store is built on this contract and says so three times in
  // prose: recordScreen, touch and pinSecret each return the IDENTICAL array
  // when nothing changed, and kiosk-devices-store.ts:265 states outright that
  // "the store skips the write for an unchanged value".
  //
  // It did not. update() called writeRaw() unconditionally, so a device probing
  // every two seconds and heartbeating every twenty was an atomic write plus
  // fsync each time, per device, onto the SD card a Pi boots from. The comments
  // described a guard that was never written.
  //
  // Every other caller spreads into a fresh object ({...cur}, {...file}) and so
  // can never hit this path — checked across all thirteen update() call sites in
  // main/. Only the kiosk mutators return the same reference, deliberately.

  // Proven by CONTENT, not by mtime. An earlier version of these compared
  // stat().mtimeMs before and after, which needed a 25ms sleep to outrun the
  // timestamp granularity -- a sleep in a test is a hint that the signal is a
  // proxy -- and CodeQL read the stat-then-read as a TOCTOU race, correctly, in
  // the sense that a file checked and then read is two different moments.
  //
  // Writing a sentinel out-of-band is both race-free and a STRICTER test: the
  // store's cache means update() never re-reads the file, so if it writes at all
  // it writes its cached value over the sentinel. The sentinel surviving is
  // direct evidence that nothing was written, rather than evidence that nothing
  // was written within a timestamp tick.

  test("an unchanged mutator does not touch the file", async () => {
    const { store, file } = freshStore();
    await store.save({ count: 1, items: ["a"] });

    // Out-of-band, behind the store's back. It never reads this -- load() serves
    // the cache -- so only a WRITE can destroy it.
    await fs.writeFile(file, '{"sentinel":true}', "utf8");

    const returned = await store.update((current) => current);

    assert.equal(
      await fs.readFile(file, "utf8"),
      '{"sentinel":true}',
      "returning the same reference must not rewrite the file",
    );
    assert.deepEqual(returned, { count: 1, items: ["a"] }, "the current value is still returned");
  });

  test("a changed mutator still writes", async () => {
    // The other half: the skip must not swallow a real edit.
    const { store, file } = freshStore();
    await store.save({ count: 1, items: ["a"] });
    await fs.writeFile(file, '{"sentinel":true}', "utf8");

    await store.update((current) => ({ ...current, count: 2 }));

    const written = JSON.parse(await fs.readFile(file, "utf8")) as Doc;
    assert.equal(written.count, 2, "a real change must reach the disk");
    assert.deepEqual(written.items, ["a"], "and must carry the rest of the record with it");
  });
});

describe("a file holding valid JSON of a kind the store does not keep", () => {
  // A `null` settings.json made every boot exit: readers took the parsed null
  // as the settings. It goes the way a file that will not parse goes: moved
  // aside whole to `<file>.corrupt-*`, the defaults served, and saves taken.
  // Refusing saves instead locked the store until someone edited the file:
  // a null messages.json answered 503 to every message, restart or not.
  for (const [what, json] of [["null", "null"], ["a number", "5"], ["a list", "[1, null]"]] as const) {
    test(`${what} in an object store: moved aside whole, defaults, and saves taken`, async () => {
      const { store, file } = freshStore();
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(file, json);
      const errors: string[] = [];
      const real = console.error;
      console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
      try {
        assert.deepEqual(await store.load(), DEFAULTS);
        assert.deepEqual(await store.load(), DEFAULTS);
      } finally {
        console.error = real;
      }
      const said = errors.filter((l) => l.startsWith(`[data-store] ${path.basename(file)} holds`));
      assert.equal(said.length, 1, errors.join("\n"));
      const aside = (await fs.readdir(DATA_DIR)).filter((f) => f.startsWith(`${path.basename(file)}.corrupt-`));
      assert.equal(aside.length, 1, `copies: ${aside.join(", ")}`);
      assert.ok(said[0]!.includes(aside[0]!), `the line does not name the copy: ${said[0]}`);
      assert.equal(await fs.readFile(path.join(DATA_DIR, aside[0]!), "utf8"), json, "the copy lost the bytes");
      assert.equal(store.refusingSaves(), null, "saves are refused");
      await store.save({ count: 1, items: [] });
      assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { count: 1, items: [] });
    });
  }

  test("an object in a list store is the wrong kind too; a store may name the kinds it reads", async () => {
    const name = `store-${n++}.json`;
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(path.join(DATA_DIR, name), "{}");
    const real = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(await new DataStore<string[]>(name, [], "runtime").load(), []);
    } finally {
      console.error = real;
    }
    const both = `store-${n++}.json`;
    await fs.writeFile(path.join(DATA_DIR, both), "[1]");
    assert.deepEqual(await new DataStore<unknown>(both, {}, "runtime", { kinds: ["object", "list"] }).load(), [1]);
  });
});

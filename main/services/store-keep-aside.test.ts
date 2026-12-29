// What a store's readers cannot use is kept in its file, not dropped by the next
// write (DataStore's `keep`): views.json's entries that are not views, and
// bar-config.json's fields the bar does not read. messages.json is runtime and
// cleared every night, so it drops what it cannot read, and says so.
//
// Its own file, written before the stores are imported: DataStore caches the
// first read, so a file written after it would never be seen. Every id is
// invented.

import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { describe, test, type TestContext } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { recordConsole } from "./fixtures/console-record.js";

const DIR = tempDataDir("store-keep-aside-");
const onDisk = (f: string) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));

const VIEW = { id: "pad", name: "Pad", kind: "custom", surface: "display", createdAt: "" };
fs.writeFileSync(path.join(DIR, "views.json"), JSON.stringify([VIEW, null, 5, { name: "no id" }]));
fs.writeFileSync(
  path.join(DIR, "bar-config.json"),
  JSON.stringify({ items: ["clock"], mobileItems: "spacer", newer: { a: 1 }, schema: 0 }),
);

/**
 * The list stores read at boot whose entries a reader dereferences, each seeded
 * with a good entry and the three shapes that broke one: null, `{}`, and the
 * entry missing what its reader cannot do without. Sorted by file, one per line:
 * [file, good, missing a field].
 */
const LISTS: [string, unknown, unknown][] = [
  ["automation-rules.json", { id: "r1", name: "Good", enabled: false, trigger: { id: "pco.item-change", params: {} }, action: { id: "companion.press", params: {} }, conditions: [] }, { name: "No id", enabled: false }],
  ["osc-targets.json", { id: "o1", name: "Good", enabled: false, offMeansOff: true, config: { host: "192.0.2.10", port: 53000 } }, { id: "o2", name: "No config", enabled: true, offMeansOff: true }],
  ["rosstalk-targets.json", { id: "t1", name: "Good", enabled: false, config: {} }, { id: "t2", name: "No config", enabled: true }],
  ["saved-colors.json", "#112233", 42],
  ["wireless-connections.json", { id: "w1", name: "Good", providerId: "none", enabled: false, config: {} }, { id: "w2", name: "No config", providerId: "none", enabled: false }],
];
for (const [file, good, missing] of LISTS) fs.writeFileSync(path.join(DIR, file), JSON.stringify([good, null, {}, missing]));

/** The same, for lists held in a field of an object store. Sorted by file, one
 *  per line: [file, field, good, missing a field, the rest of the file]. */
const FIELDS: [string, string, unknown, unknown, Record<string, unknown>][] = [
  ["host-names.json", "accepted", { name: "stage.example.org", acceptedAt: "2026-12-01T00:00:00.000Z" }, { acceptedAt: "2026-12-01T00:00:00.000Z" }, { dismissed: [] }],
  ["scores-favourites.json", "favourites", { teamId: "1", league: "mlb", name: "Good" }, { teamId: "2", league: "a-newer-league", name: "Newer" }, {}],
  ["settings.json", "outputs", { id: "display-1", name: "Screen", viewId: null }, { name: "No id", viewId: null }, {}],
  ["video-feeds.json", "feeds", { id: "good", name: "Good", source: { kind: "pull", url: "rtsp://192.0.2.10/stream", username: "" } }, { id: "no-source", name: "No source" }, {}],
];
for (const [file, field, good, missing, rest] of FIELDS) fs.writeFileSync(path.join(DIR, file), JSON.stringify({ ...rest, [field]: [good, null, {}, missing] }));

// The layout libraries keep only what is not an object aside: a delete and the
// image prune read every entry's fields.
const LAYOUT = { version: 1, canvas: { width: 1920, height: 1080 }, objects: [] };
fs.writeFileSync(path.join(DIR, "layout-templates.json"), JSON.stringify([null, { id: "t1", name: "Blank", layout: LAYOUT }, 5, { id: "t2", name: "Other", layout: LAYOUT }]));
fs.writeFileSync(path.join(DIR, "layout-groups.json"), JSON.stringify([{ id: "g1", name: "Header", object: { id: "o" } }, null, { id: "g2", name: "Footer", object: { id: "p" } }]));

const { viewsStore } = await import("./views-store.js");
const { barConfigStore } = await import("./bar-config-store.js");
const { restoreCheckFor } = await import("./stores.js");
const { messagesStore } = await import("./messages-store.js");
const { DataStore, keepUnreadableEntries } = await import("./data-store.js");

describe("views.json entries that are not views", () => {
  test("are left out of what a load serves, and written back by a save", async (t) => {
    const said = recordConsole(t);
    assert.deepEqual(await viewsStore.load(), [VIEW]);
    assert.equal(said.text("warn").filter((l) => l.startsWith("[stage-controller] views.json: skipped 3 entry(s)")).length, 1, said.text("warn").join("\n"));
    await viewsStore.save([{ ...VIEW, name: "Renamed" }] as never);
    assert.deepEqual(onDisk("views.json"), [{ ...VIEW, name: "Renamed" }, null, 5, { name: "no id" }]);
  });

  test("do not refuse a restore: kept, with a line each", async (t) => {
    const said = recordConsole(t);
    const result = await restoreCheckFor("views.json")!([VIEW, null]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(said.text("warn").filter((l) => l.startsWith("[config-snapshot] restore: views.json entry 2")).length, 1, said.text("warn").join("\n"));
  });
});

describe("a list store's entries no reader can use", () => {
  const restoreOf = new Map<string, Awaited<ReturnType<NonNullable<ReturnType<typeof restoreCheckFor>>>>>();
  const stores = {
    "automation-rules.json": async () => {
      const { automationStore } = await import("./automation-store.js");
      return { load: () => automationStore.loadRules(), save: (v: unknown[]) => automationStore.saveRules(v as never) };
    },
    "osc-targets.json": async () => (await import("./osc-store.js")).oscStore,
    "rosstalk-targets.json": async () => (await import("./rosstalk-store.js")).rosstalkTargets,
    "saved-colors.json": async () => {
      const { savedColorsStore } = await import("./saved-colors-store.js");
      await savedColorsStore.init();
      return { load: async () => savedColorsStore.all(), save: async () => void (await savedColorsStore.add("#112233")) };
    },
    "wireless-connections.json": async () => (await import("./wireless-store.js")).wirelessStore,
  } as Record<string, () => Promise<{ load: () => Promise<unknown[]>; save: (v: unknown[]) => Promise<void> }>>;
  assert.deepEqual(Object.keys(stores), LISTS.map(([f]) => f));

  for (const [file, good, missing] of LISTS) {
    test(`${file}: null, {} and an entry missing a field are left out, named once, and written back in place`, async (t) => {
      const said = recordConsole(t);
      const store = await stores[file]!();
      const read = await store.load();
      assert.equal(read.length, 1, JSON.stringify(read));
      assert.equal(typeof good === "string" ? read[0] : (read[0] as { id: unknown }).id, typeof good === "string" ? good : (good as { id: unknown }).id);
      await store.load();
      const named = said.text("warn").filter((l) => l.includes(`${file}: skipped 3 entry(s) no reader can use`));
      assert.equal(named.length, 1, said.text("warn").join("\n"));
      assert.match(named[0]!, /entry 2: (not an object|not text); entry 3: (no id|not text); entry 4/);
      await store.save(read);
      assert.deepEqual(onDisk(file).slice(1), [null, {}, missing], "a save dropped or rewrote what it could not read");
      restoreOf.set(file, await restoreCheckFor(file)!(onDisk(file)));
    });
  }

  const objects = {
    "host-names.json": async () => (await import("./host-names.js")).hostNamesConfigStore,
    "scores-favourites.json": async () => (await import("./scores-store.js")).scoresFavourites,
    "settings.json": async () => {
      const { settingsStore } = await import("./settings-store.js");
      return { load: () => settingsStore.load(), save: (v: never) => settingsStore.patch({ outputs: (v as { outputs: never }).outputs }).then(() => undefined) };
    },
    "video-feeds.json": async () => (await import("./video/feed-store.js")).videoFeedsStore,
  } as Record<string, () => Promise<{ load: () => Promise<unknown>; save: (v: never) => Promise<void> }>>;
  assert.deepEqual(Object.keys(objects), FIELDS.map(([f]) => f));

  for (const [file, field, good, missing] of FIELDS) {
    test(`${file}'s ${field}: null, {} and an entry missing a field are left out, named once, and written back in place`, async (t) => {
      const said = recordConsole(t);
      const store = await objects[file]!();
      const read = (await store.load()) as Record<string, unknown[]>;
      assert.deepEqual(read[field], [good]);
      const named = said.text("warn").filter((l) => l.includes(`${file}'s ${field}: skipped 3 entry(s) no reader can use`));
      assert.equal(named.length, 1, said.text("warn").join("\n"));
      await store.save(read as never);
      assert.deepEqual(onDisk(file)[field], [good, null, {}, missing], "a save dropped or rewrote what it could not read");
      restoreOf.set(file, await restoreCheckFor(file)!(onDisk(file)));
    });
  }

  // A backup carries the file as it is, kept entries and all, and a restore of it
  // takes them as they are, in their places, saying so in its reply: the server
  // it lands on keeps them aside as this one does. Sorted, one per line.
  const RESTORED = [
    "automation-rules.json",
    "host-names.json",
    "osc-targets.json",
    "rosstalk-targets.json",
    "saved-colors.json",
    "scores-favourites.json",
    "settings.json",
    "video-feeds.json",
    "wireless-connections.json",
  ];
  // The two that keep credentials out of their file take no kept entry from a
  // backup (it may hold one): left out, and named, while the backup restores.
  const LEFT_OUT = ["video-feeds.json", "wireless-connections.json"];
  test("a backup of a file holding them restores, with them as they are, or left out where the file keeps no credential", () => {
    assert.deepEqual([...restoreOf.keys()].sort(), RESTORED);
    for (const [file, r] of restoreOf) {
      assert.ok(r.ok, `${file} was refused: ${JSON.stringify(r)}`);
      const field = FIELDS.find(([f]) => f === file)?.[1];
      const list = (field ? (r.value as Record<string, unknown>)[field] : r.value) as unknown[];
      const missing = field ? FIELDS.find(([f]) => f === file)![3] : LISTS.find(([f]) => f === file)![2];
      if (LEFT_OUT.includes(file)) {
        assert.equal(list.length, 1, `${file} restored an entry it cannot read: ${JSON.stringify(list)}`);
        assert.ok(r.leftOut?.some((l) => l.startsWith(`${file}`) && l.includes("not restored")), `${file}'s reply did not say so: ${JSON.stringify(r)}`);
        continue;
      }
      assert.deepEqual(list.slice(1), [null, {}, missing], `${file} did not restore them as they are`);
      assert.ok(r.kept?.some((l) => l.startsWith(`${file}`) && l.includes("kept as it is")), `${file}'s reply did not say so: ${JSON.stringify(r)}`);
      assert.equal(r.leftOut, undefined, `${file}: a kept entry was reported as left out`);
    }
  });

  test("a kept entry goes back at the place it held, or at the end once the list is shorter", () => {
    const keep = keepUnreadableEntries<string>("x.json", "x", (e) => (typeof e === "string" ? null : "not text"));
    const { value, kept } = keep.split(["a", 1, "b", "c", 2] as never);
    assert.deepEqual(value, ["a", "b", "c"]);
    assert.deepEqual(keep.join(["a", "b", "c"], kept), ["a", 1, "b", "c", 2]);
    assert.deepEqual(keep.join(["c", "b", "a"], kept), ["c", 1, "b", "a", 2]);
    assert.deepEqual(keep.join([], kept), [1, 2]);
  });
});

describe("the keep mechanism, through a store that reads and writes its file", () => {
  const ok = (e: unknown) => (typeof e === "object" && e !== null && typeof (e as { id?: unknown }).id === "string" ? null : "no id");
  let n = 0;
  const fresh = (contents: unknown) => {
    const file = `kept-mechanism-${n++}.json`;
    fs.writeFileSync(path.join(DIR, file), JSON.stringify(contents));
    return { file, store: new DataStore<{ id: string }[]>(file, [], "runtime", { keep: keepUnreadableEntries(file, "kept", ok) }) };
  };

  test("names what it keeps once per boot: a reload of the same file, or of a save that moved it, says nothing new", async (t) => {
    const said = recordConsole(t);
    const { file, store } = fresh([{ id: "a" }, { id: "b" }, null]);
    await store.load();
    await store.reload();
    // Both good entries removed: the kept one moves from entry 3 to entry 1.
    await store.update(() => []);
    assert.deepEqual(onDisk(file), [null]);
    await store.reload();
    assert.equal(said.text("warn").filter((l) => l.includes(`${file}: skipped`)).length, 1, said.text("warn").join("\n"));
    fs.writeFileSync(path.join(DIR, file), JSON.stringify([{ id: "a" }, null, 5]));
    await store.reload();
    assert.equal(said.text("warn").filter((l) => l.includes(`${file}: skipped`)).length, 2, "a file holding a different set was not named");
  });

  test("a save before any read keeps what the file holds", async () => {
    const { file, store } = fresh([{ id: "a" }, null]);
    await store.save([{ id: "x" }]);
    assert.deepEqual(onDisk(file), [{ id: "x" }, null]);
  });

  test("a save before any read onto a file that will not parse moves it aside first, as a read does", async (t) => {
    const said = recordConsole(t);
    const file = `kept-mechanism-${n++}.json`;
    fs.writeFileSync(path.join(DIR, file), "{ not json");
    const store = new DataStore<{ id: string }[]>(file, [], "runtime", { keep: keepUnreadableEntries(file, "kept", ok) });
    await store.save([{ id: "x" }]);
    assert.deepEqual(onDisk(file), [{ id: "x" }]);
    const copies = fs.readdirSync(DIR).filter((f) => f.startsWith(`${file}.corrupt-`));
    assert.equal(copies.length, 1, "no .corrupt- copy of the file the save replaced");
    assert.equal(fs.readFileSync(path.join(DIR, copies[0]!), "utf8"), "{ not json");
    assert.equal(said.text("error").filter((l) => l.startsWith(`[data-store] ${file} could not be parsed`) && l.includes(`Moved aside to ${copies[0]}`)).length, 1, said.text("error").join("\n"));
  });

  // chmod cannot take read access away on Windows, nor from root.
  const cannotUnread = process.platform === "win32" || process.getuid?.() === 0;
  test("a save before any read onto a file it cannot read fails, and leaves the file as it is", { skip: cannotUnread && "chmod cannot take read access away here" }, async () => {
    const file = `kept-mechanism-${n++}.json`;
    const full = path.join(DIR, file);
    fs.writeFileSync(full, JSON.stringify([{ id: "a" }, { name: "kept, no id" }]));
    fs.chmodSync(full, 0o000);
    try {
      const store = new DataStore<{ id: string }[]>(file, [], "runtime", { keep: keepUnreadableEntries(file, "kept", ok) });
      await assert.rejects(store.save([{ id: "b" }]), /could not be read/);
    } finally {
      fs.chmodSync(full, 0o600);
    }
    assert.deepEqual(onDisk(file), [{ id: "a" }, { name: "kept, no id" }], "an unreadable file was replaced");
  });

  test("a copy that cannot be named is said, not thrown out of the read", async (t) => {
    // Its .corrupt- name is past the 255 a file name may have, so even asking whether it exists fails.
    const said = recordConsole(t);
    const file = `${"x".repeat(240)}.json`;
    fs.writeFileSync(path.join(DIR, file), "{ not json");
    const store = new DataStore<{ id: string }[]>(file, [], "runtime", { keep: keepUnreadableEntries(file, "kept", ok) });
    assert.deepEqual(await store.load(), []);
    assert.equal(said.text("error").filter((l) => l.includes("could not be moved aside (")).length, 1, said.text("error").join("\n"));
  });

  test("a save before any read onto a file it cannot move aside fails, and leaves the file as it is", async () => {
    // 236 characters: its .corrupt- name passes the 255 a file name may have, and
    // the save's own temporary name does not, so only the move aside fails.
    const file = `${"y".repeat(231)}.json`;
    fs.writeFileSync(path.join(DIR, file), "{ not json");
    const store = new DataStore<{ id: string }[]>(file, [], "runtime", { keep: keepUnreadableEntries(file, "kept", ok) });
    await assert.rejects(store.save([{ id: "x" }]), /nor moved aside/);
    assert.equal(fs.readFileSync(path.join(DIR, file), "utf8"), "{ not json", "the save replaced a file it could not move aside");
  });

  /** While `run` runs, every rename `refused` picks fails, as one of a file another program holds does. */
  async function withRenameRefused(t: TestContext, refused: (from: string) => boolean, run: () => Promise<unknown>): Promise<void> {
    const real = fsp.rename;
    const rename = t.mock.method(fsp, "rename", async (from: string, to: string) => {
      if (refused(from)) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return real(from, to);
    });
    syncBuiltinESMExports();
    try {
      await run();
    } finally {
      rename.mock.restore();
      syncBuiltinESMExports();
    }
  }
  const setAside = (file: string) => fs.readdirSync(DIR).filter((f) => f.startsWith(`${file}.corrupt-`)).map((f) => fs.readFileSync(path.join(DIR, f), "utf8"));
  /** A store whose file will not parse, with `keep` or without. */
  function damaged(keep: boolean) {
    const file = `kept-mechanism-${n++}.json`;
    fs.writeFileSync(path.join(DIR, file), "{ not json");
    return { file, store: new DataStore<{ id: string }[]>(file, [], "runtime", keep ? { keep: keepUnreadableEntries(file, "kept", ok) } : {}) };
  }

  for (const [when, keep, first] of [
    ["a save before any read", true, async () => {}],
    ["a read, with keep", true, (store: { load(): Promise<unknown> }) => store.load()],
    ["a read, without keep", false, (store: { load(): Promise<unknown> }) => store.load()],
  ] as const) {
    test(`a damaged file that will not move is copied aside before a save replaces it: found by ${when}`, async (t) => {
      const said = recordConsole(t);
      const { file, store } = damaged(keep);
      await withRenameRefused(t, (from) => from === path.join(DIR, file), async () => {
        await first(store);
        await store.save([{ id: "y" }]);
      });
      assert.deepEqual([onDisk(file), setAside(file)], [[{ id: "y" }], ["{ not json"]]);
      const lines = said.text("error").filter((l) => l.includes(`${file} could not be parsed`));
      assert.equal(lines.length, 1, said.text().join("\n"));
      assert.match(lines[0]!, /Could not be moved aside \(EBUSY: .*\), so copied to \S+\.corrupt-\d+ and starting fresh/);
    });
  }

  test("a damaged file that will not move is copied once, however often it is read, and again when its bytes change", async (t) => {
    recordConsole(t);
    const { file, store } = damaged(false);
    const full = path.join(DIR, file);
    await withRenameRefused(t, (from) => from === full, async () => {
      await store.load();
      await store.reload();
      await new DataStore<{ id: string }[]>(file, [], "runtime").load();
      assert.deepEqual(setAside(file), ["{ not json"]);
      fs.writeFileSync(full, "{ other");
      await store.reload();
    });
    assert.deepEqual(setAside(file).sort(), ["{ not json", "{ other"]);
  });

  test("the save after one that could neither move nor copy the file aside keeps a copy of it before replacing it", async (t) => {
    recordConsole(t);
    const { file, store } = damaged(true);
    await withRenameRefused(t, () => true, () => assert.rejects(store.save([{ id: "x" }]), /nor moved aside/));
    await store.save([{ id: "y" }]);
    assert.deepEqual([onDisk(file), setAside(file)], [[{ id: "y" }], ["{ not json"]], "the second save replaced the file with no copy kept");
  });

  test("a first save beside a first read of a file that will not parse is not refused, and one copy is kept", async (t) => {
    recordConsole(t);
    const { file, store } = damaged(true);
    await Promise.all([store.load(), store.save([{ id: "x" }])]);
    assert.deepEqual([onDisk(file), setAside(file)], [[{ id: "x" }], ["{ not json"]]);
  });

  test("two files set aside in one millisecond keep both copies", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
    const file = `kept-mechanism-${n++}.json`;
    for (const bytes of ["{ first", "{ second"]) {
      fs.writeFileSync(path.join(DIR, file), bytes);
      await new DataStore<{ id: string }[]>(file, [], "runtime", { keep: keepUnreadableEntries(file, "kept", ok) }).load();
    }
    const copies = fs.readdirSync(DIR).filter((f) => f.startsWith(`${file}.corrupt-`)).map((f) => fs.readFileSync(path.join(DIR, f), "utf8")).sort();
    assert.deepEqual(copies, ["{ first", "{ second"]);
  });

  test("a reload onto a file that is gone, or will not parse, forgets what the old one held", async () => {
    const { file, store } = fresh([{ id: "a" }, null]);
    await store.load();
    fs.rmSync(path.join(DIR, file));
    await store.reload();
    await store.save([{ id: "x" }]);
    assert.deepEqual(onDisk(file), [{ id: "x" }], "the old file's kept entry came back into a new one");
    const other = fresh([{ id: "a" }, null]);
    await other.store.load();
    fs.writeFileSync(path.join(DIR, other.file), "{ not json");
    await other.store.reload();
    await other.store.save([{ id: "y" }]);
    assert.deepEqual(onDisk(other.file), [{ id: "y" }]);
  });
});

describe("a saved layout or group that is not an object", () => {
  test("does not stop a delete, and stays in its file", async () => {
    const library = await import("./layout-library.js");
    assert.deepEqual((await library.listLayoutTemplates()).map((t) => t.id), ["t1", "t2"]);
    await library.deleteLayoutTemplate("t1");
    // Each at the place it held, or at the end once the list is shorter.
    assert.deepEqual(onDisk("layout-templates.json"), [null, { id: "t2", name: "Other", layout: LAYOUT }, 5]);
    await library.deleteLayoutGroup("g2");
    assert.deepEqual(onDisk("layout-groups.json"), [{ id: "g1", name: "Header", object: { id: "o" } }, null]);
  });
});

describe("bar-config.json fields the bar does not read", () => {
  test("a set that is not a list is not written over by the start-up stamp", async () => {
    assert.equal(await barConfigStore.init(), null);
    assert.deepEqual(barConfigStore.get().mobileItems, []);
    assert.equal(onDisk("bar-config.json").mobileItems, "spacer", "the start-up stamp wrote over the phone set");
  });

  test("a save of the other set keeps it, and a field this build does not know", async () => {
    await barConfigStore.set({ items: ["clock", "spacer"] });
    const file = onDisk("bar-config.json");
    assert.deepEqual(file.items, ["clock", "spacer"]);
    assert.equal(file.mobileItems, "spacer", "a save of the desktop bar replaced the phone set it never read");
    assert.deepEqual(file.newer, { a: 1 }, "a field this build does not know was dropped");
  });

  test("a save of that set that fails leaves it in the file through the next save of the other", async () => {
    const { tearing } = await import("./fixtures/tear-writes.js");
    await tearing((f) => f.includes("bar-config.json"), async () => {
      await assert.rejects(barConfigStore.set({ mobileItems: ["live-timer"] }));
    });
    await barConfigStore.set({ items: ["clock"] });
    const file = onDisk("bar-config.json");
    assert.equal(file.mobileItems, "spacer", "the failed phone save's replacement of the set landed with the desktop save after it");
    assert.deepEqual(file.items, ["clock"]);
  });

  test("a save of that set replaces it", async () => {
    await barConfigStore.set({ mobileItems: ["clock"] });
    const file = onDisk("bar-config.json");
    assert.deepEqual(file.mobileItems, ["clock"]);
    assert.deepEqual(file.newer, { a: 1 });
  });
});

describe("messages.json fields this build does not read", () => {
  test("are said once on [messages], as they are not kept", async (t) => {
    const said = recordConsole(t);
    fs.writeFileSync(path.join(DIR, "messages.json"), JSON.stringify({ lastClearedDate: null, messages: [], newer: 1, other: 2 }));
    await messagesStore.reload();
    assert.equal(said.text("warn").filter((l) => l.startsWith("[messages] messages.json: left out 2 field(s)")).length, 1, said.text("warn").join("\n"));
  });
});

// No stored shape can stop the server. For every file a store keeps, the file
// is written as `null`, a number, a list and an object the store does not
// expect, and the real server.ts is started on it: it must listen and serve
// /api/state, and make at most one copy of the file aside, never another on the
// next start. A file of a kind the store does not keep (null, a number, a list
// where it keeps an object or the reverse) is served as the defaults and left
// byte for byte as it was. A file of the right kind holding junk may be
// rewritten by a start-up migration, as any file of that kind is; what that
// migration keeps is its own store's business, not this table's.
//
// A `null` settings.json, a null layout object in views.json and a null slot in
// slots.json each made every boot exit, a crash loop under a supervisor until
// someone edited the file by hand.
//
// The table is the store registry itself, so a store added later is booted
// here without anyone listing it. Each boot is its own process on its own data
// dir; an in-process init() shares the stores' caches and would not read the
// file. Every name is invented.

import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { bootServer, snapshotDir, type Booted } from "./fixtures/boot-server.js";
import { tempDataDir } from "./fixtures/temp-data-dir.js";

// Only so importing the stores to read the registry touches no real data dir.
tempDataDir("stage-boot-shapes-registry-", { home: true });
await import("./stores.js");
const { allStores } = await import("./store-registry.js");

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** The values every file is booted over. Sorted, one per line. */
const VALUES: [string, string][] = [
  ["a list", "[1, \"two\", null]"],
  ["a number", "5"],
  ["an object it does not expect", "{\"unexpected\": [null, 5]}"],
  ["null", "null"],
];

/** Every file a store keeps, by the registry (a keyed store's directory is not one). */
const FILES = allStores()
  .filter((s) => s.kind === "file")
  .map((s) => s.filename)
  .sort();

/** What starting on an empty dir writes, so a case is judged on what it adds. */
let baseline: Set<string> | null = null;
/** The empty dir after that start: a settled install to copy. */
let settled: string | null = null;
async function emptyBootFiles(): Promise<Set<string>> {
  if (baseline) return baseline;
  const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-shapes-"));
  dirs.push(dir);
  settled = dir;
  const r = await bootServer(dir);
  assert.equal(r.ended, "listening", `an empty data dir did not start:\n${r.output.slice(-2000)}`);
  baseline = new Set(readdirSync(dir));
  return baseline;
}

interface Case {
  file: string;
  what: string;
  json: string;
}

interface Outcome {
  booted: Booted;
  /** The line the store logged for a file of the wrong kind, if any. */
  wrongKind: boolean;
  /** The seeded file's bytes changed, or it is gone. */
  changed: boolean;
  /** Files the boot made that an empty-dir boot does not. */
  added: string[];
  /** Files a SECOND boot added on top of the first's. */
  addedAgain: string[];
}

async function run(c: Case, empty: Set<string>, into?: string): Promise<Outcome> {
  const dir = into ?? mkdtempSync(path.join(tmpdir(), "stage-boot-shapes-"));
  if (!into) dirs.push(dir);
  writeFileSync(path.join(dir, c.file), c.json);
  const before = snapshotDir(dir).get(c.file);
  const booted = await bootServer(dir);
  const after1 = snapshotDir(dir);
  const added = [...after1.keys()].filter((f) => f !== c.file && !empty.has(f));
  let addedAgain: string[] = [];
  // Boot again only where the first boot set something aside: a copy made on
  // every start fills the data dir on a box that restarts nightly.
  if (booted.ended === "listening" && added.length > 0) {
    await bootServer(dir);
    addedAgain = [...snapshotDir(dir).keys()].filter((f) => !after1.has(f) && !empty.has(f));
  }
  const wrongKind = booted.output.includes(`[data-store] ${c.file} holds `);
  return { booted, wrongKind, changed: after1.get(c.file) !== before, added, addedAgain };
}

/** Run `fn` over `items`, `width` at a time. */
async function pool<T, R>(items: readonly T[], width: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/** Shapes inside a file of the right kind that once stopped every start. Each
 *  is written into a copy of a settled install (an empty dir after one start),
 *  so no migration has a reason of its own to rewrite the file. Sorted, one
 *  per line: [what, file, edit of its parsed contents, copies the first start
 *  may set aside]. */
type Json = Record<string, any>;
const customView = (objects: unknown[]) => ({ id: "pad", name: "Pad", kind: "custom", surface: "display", createdAt: "", layout: { version: 1, canvas: { width: 1920, height: 1080 }, objects } });
const INNER: [string, string, (j: Json) => unknown, number][] = [
  ["a sidebar that breaks its rules", "sidebar-config.json", () => ({ hidden: 5 }), 1],
  ["a slot list that is not a list", "slots.json", (j) => ({ ...j, defaults: { ...j.defaults, "display-1": { "100": "x" }, b2: 5 }, overrides: { "display-1": { "200": 7 } } }), 0],
  ["a slot that is null, with a service type selected", "slots.json", (j) => ({ ...j, defaults: { ...j.defaults, "display-1": { "100": [null] } } }), 0],
  ["a view's layout object that is null", "views.json", (j) => [...(j as unknown as unknown[]), customView([null])], 0],
  ["a view's layout object with a null config", "views.json", (j) => [...(j as unknown as unknown[]), customView([{ id: "o", x: 0, y: 0, w: 1, h: 1, z: 0, config: null }])], 0],
];

describe("a shape inside a file that once stopped every start", { timeout: 300_000 }, () => {
  for (const [what, file, edit, copies] of INNER) {
    it(`${what} (${file}): starts, file as it was, at most ${copies} cop${copies === 1 ? "y" : "ies"} aside, once`, async () => {
      const empty = await emptyBootFiles();
      const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-shapes-"));
      dirs.push(dir);
      for (const f of readdirSync(settled!)) if (f.endsWith(".json")) copyFileSync(path.join(settled!, f), path.join(dir, f));
      // A service type selected, so a stored slot is resolved at boot.
      const settings = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as Json;
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ ...settings, serviceTypeId: "100" }));
      const target = path.join(dir, file);
      const current = file === "sidebar-config.json" ? {} : (JSON.parse(readFileSync(target, "utf8")) as Json);
      const o = await run({ file, what, json: JSON.stringify(edit(current)) }, empty, dir);
      assert.equal(o.booted.ended, "listening", `did not start:\n${o.booted.output.slice(-3000)}`);
      assert.equal(o.booted.stateStatus, 200);
      assert.equal(o.changed, false, "the file was rewritten or removed");
      assert.ok(o.added.length <= copies, `set aside: ${o.added.join(", ")}`);
      assert.deepEqual(o.addedAgain, [], "the next start set aside another copy");
    });
  }
});

describe("every store file, holding a shape no reader expects, at boot", { timeout: 900_000 }, () => {
  it("the registry is read: this is not an empty table", () => {
    // Floor only: the registry test owns the exact list of stores.
    assert.ok(FILES.length >= 30, `only ${FILES.length} store files: ${FILES.join(", ")}`);
  });

  it("starts, serves /api/state, leaves the file as it was, and sets at most one copy aside, once", async () => {
    const empty = await emptyBootFiles();
    const cases: Case[] = FILES.flatMap((file) => VALUES.map(([what, json]) => ({ file, what, json })));
    const outcomes = await pool(cases, 3, (c) => run(c, empty));
    const failures: string[] = [];
    outcomes.forEach((o, i) => {
      const c = cases[i]!;
      const name = `${c.file} holding ${c.what}`;
      if (o.booted.ended !== "listening") {
        const lines = o.booted.output.split("\n");
        const why = lines.find((l) => l.includes("uncaught exception")) ?? lines.find((l) => /TypeError|Error:/.test(l)) ?? o.booted.output.slice(-300);
        failures.push(`${name}: did not start (${o.booted.ended}): ${why.slice(0, 300)}`);
        return;
      }
      if (o.booted.stateStatus !== 200) failures.push(`${name}: /api/state answered ${o.booted.stateStatus}`);
      if (o.changed && o.wrongKind) failures.push(`${name}: read as the wrong kind, and still rewritten or removed`);
      // Null and a number are no kind any store keeps.
      if ((c.json === "null" || c.json === "5") && !o.wrongKind && o.changed) failures.push(`${name}: rewritten without a line saying the file is the wrong kind`);
      if (o.added.length > 1) failures.push(`${name}: set aside ${o.added.length} copies: ${o.added.join(", ")}`);
      if (o.addedAgain.length > 0) failures.push(`${name}: the next start set aside another: ${o.addedAgain.join(", ")}`);
    });
    assert.deepEqual(failures, []);
  });
});

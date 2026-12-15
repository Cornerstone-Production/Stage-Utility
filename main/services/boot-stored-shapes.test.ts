// No stored shape can stop the server. For every file a store keeps, the file
// is written as `null`, a number, a list and an object the store does not
// expect, and the real server.ts is started on it: it must listen and serve
// /api/state, and make at most one copy of the file aside, never another on the
// next start. A file of a kind the store does not keep (null, a number, a list
// where it keeps an object or the reverse) is moved aside whole, as a file that
// will not parse is (`<file>.corrupt-*`, its bytes as they were), and the store
// starts from its defaults and takes saves. A file of the right kind holding junk may be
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
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { bootServer, type Booted } from "./fixtures/boot-server.js";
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

/** Every file a store keeps, by the registry: a DataStore's file, and a keyed
 *  store's old single file (its per-service files are in INNER below). */
const FILES = allStores()
  .map((s) => s.filename)
  .sort();

/**
 * The right-kind cases a start-up migration rewrites, as observed. Each is a
 * store's own reading of junk of the kind it keeps, not a crash, and is listed
 * so a new one is a decision: sorted, one per line. bar-config and views keep
 * what they cannot read and write it back (store-keep-aside.test.ts); messages
 * is runtime, cleared nightly, and says on [messages] what it drops.
 * history-repairs and settings keep every key and add their own. slots reads a list as its v0 shape and an
 * object holding a list as its v1 shape, and moves either onto a board. The
 * three keyed stores split their old single file and move it aside whole, as
 * `<file>.migrated`.
 */
const REWRITTEN = [
  "attendance-history.json holding an object it does not expect",
  "bar-config.json holding an object it does not expect",
  "history-repairs.json holding an object it does not expect",
  "messages.json holding an object it does not expect",
  "service-timeline.json holding an object it does not expect",
  "settings.json holding an object it does not expect",
  "slots.json holding a list",
  "slots.json holding an object it does not expect",
  "spl-history.json holding an object it does not expect",
  "views.json holding a list",
];

/** An empty dir after one start: a settled install, for INNER to copy. */
let settled: string | null = null;
async function settledInstall(): Promise<string> {
  if (settled) return settled;
  const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-shapes-"));
  dirs.push(dir);
  const r = await bootServer(dir, 120_000);
  assert.equal(r.ended, "listening", `an empty data dir did not start:\n${r.output.slice(-2000)}`);
  settled = dir;
  return dir;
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
  /** Every `.corrupt-*` copy beside it holds the seeded bytes, named on the line
   *  that says the file held the wrong kind. */
  keptAside: boolean;
  /** The `.corrupt-*` copies the boot set beside it. */
  corrupt: string[];
  /** Copies of the file the boot set beside it (`<file>.<anything>`). */
  added: string[];
  /** Copies a SECOND boot set beside it on top of the first's. */
  addedAgain: string[];
}

/** The copies of `file` beside it: every name in its folder that starts `<name>.`. */
function copiesOf(dir: string, file: string): string[] {
  const where = path.dirname(path.join(dir, file));
  const prefix = `${path.basename(file)}.`;
  return existsSync(where) ? readdirSync(where).filter((f) => f.startsWith(prefix)).sort() : [];
}

const bytesOf = (p: string): string | null => (existsSync(p) ? readFileSync(p).toString("base64") : null);

async function run(c: Case, into?: string): Promise<Outcome> {
  const dir = into ?? mkdtempSync(path.join(tmpdir(), "stage-boot-shapes-"));
  if (!into) dirs.push(dir);
  const target = path.join(dir, c.file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, c.json);
  const before = bytesOf(target);
  // A copy aside is set by the line that names it, in the same read: wait for
  // that line, since a store read after the server listens says it late.
  const base = path.basename(c.file);
  const named = (output: string) => copiesOf(dir, c.file).filter((f) => f.includes(".corrupt-")).every((f) => output.includes(`Moved aside to ${f}`));
  const booted = await bootServer(dir, 120_000, named);
  const added = copiesOf(dir, c.file);
  let addedAgain: string[] = [];
  // Boot again only where the first boot set a copy aside: a copy made on
  // every start fills the data dir on a box that restarts nightly.
  if (booted.ended === "listening" && added.length > 0) {
    await bootServer(dir, 120_000);
    addedAgain = copiesOf(dir, c.file).filter((f) => !added.includes(f));
  }
  const wrongKind = booted.output.includes(`[data-store] ${base} holds `);
  const corrupt = added.filter((f) => f.includes(".corrupt-"));
  const keptAside = corrupt.length > 0 && corrupt.every((f) => bytesOf(path.join(path.dirname(target), f)) === before && booted.output.includes(`[data-store] ${base} holds `) && booted.output.includes(`Moved aside to ${f}`));
  return { booted, wrongKind, changed: bytesOf(target) !== before, keptAside, corrupt, added, addedAgain };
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
  ["a per-service arrival record that is null", "attendance-history/100-200-0900.json", () => null, 0],
  ["a per-service timeline that is null", "service-timeline/100-200-0900.json", () => null, 0],
  ["a slot list that is not a list", "slots.json", (j) => ({ ...j, defaults: { ...j.defaults, "display-1": { "100": "x" }, b2: 5 }, overrides: { "display-1": { "200": 7 } } }), 0],
  ["a slot that is null, with a service type selected", "slots.json", (j) => ({ ...j, defaults: { ...j.defaults, "display-1": { "100": [null] } } }), 0],
  ["a view's layout object that is null", "views.json", (j) => [...(j as unknown as unknown[]), customView([null])], 0],
  ["a view's layout object with a null config", "views.json", (j) => [...(j as unknown as unknown[]), customView([{ id: "o", x: 0, y: 0, w: 1, h: 1, z: 0, config: null }])], 0],
];

describe("a shape inside a file that once stopped every start", { timeout: 300_000 }, () => {
  for (const [what, file, edit, copies] of INNER) {
    it(`${what} (${file}): starts, file as it was, at most ${copies} cop${copies === 1 ? "y" : "ies"} aside, once`, { timeout: 300_000 }, async () => {
      const from = await settledInstall();
      const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-shapes-"));
      dirs.push(dir);
      for (const f of readdirSync(from)) if (f.endsWith(".json")) copyFileSync(path.join(from, f), path.join(dir, f));
      // A service type selected, so a stored slot is resolved at boot.
      const settings = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as Json;
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ ...settings, serviceTypeId: "100" }));
      const target = path.join(dir, file);
      const current = existsSync(target) ? (JSON.parse(readFileSync(target, "utf8")) as Json) : {};
      const o = await run({ file, what, json: JSON.stringify(edit(current)) }, dir);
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

  // Its own limit: the runner's per-test default (two minutes) is shorter than
  // this table takes under a full suite's load.
  it("starts, serves /api/state, moves a wrong-kind file aside whole, and sets at most one copy aside, once", { timeout: 900_000 }, async () => {
    const cases: Case[] = FILES.flatMap((file) => VALUES.map(([what, json]) => ({ file, what, json })));
    const outcomes = await pool(cases, 2, (c) => run(c));
    // The kinds each store reads, by the registry: a seeded file of one of them
    // is never moved aside, whatever it holds.
    const kindOf = (v: unknown) => (Array.isArray(v) ? "list" : v !== null && typeof v === "object" ? "object" : "other");
    const readKinds = new Map(allStores().map((s) => [s.filename, s.jsonKinds ?? []]));
    const keeps = (file: string, json: string) => readKinds.get(file)!.some((k) => k === "other" || k === kindOf(JSON.parse(json)));
    const failures: string[] = [];
    const rewritten: string[] = [];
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
      if (o.wrongKind && !o.keptAside) failures.push(`${name}: read as the wrong kind, and its bytes not kept in a .corrupt- copy: ${o.added.join(", ")}`);
      if (o.corrupt.length > 0 && keeps(c.file, c.json)) failures.push(`${name}: a file of the kind its store keeps was moved aside`);
      if (o.corrupt.length > 0 && !o.keptAside) failures.push(`${name}: moved aside to ${o.corrupt.join(", ")} without the line that says it held the wrong kind and names the copy`);
      if (o.changed && !o.wrongKind) rewritten.push(name);
      if (o.added.length > 1) failures.push(`${name}: set aside ${o.added.length} copies: ${o.added.join(", ")}`);
      if (o.addedAgain.length > 0) failures.push(`${name}: the next start set aside another: ${o.addedAgain.join(", ")}`);
    });
    assert.deepEqual(failures, []);
    assert.deepEqual(rewritten.sort(), REWRITTEN, "the right-kind files a start rewrote are not the ones listed");
  });
});

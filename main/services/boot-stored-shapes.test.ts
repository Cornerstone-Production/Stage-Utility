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

/** Entries inside a file of the kind its store keeps, each booted only for the
 *  files of that kind: an empty entry and one with nothing but an id and a name
 *  (an OSC, RossTalk or wireless entry like that stopped every start, reading
 *  `config` off it), and an empty or null value in an object. Sorted, one per line. */
const ENTRY_VALUES: [string, string][] = [
  ["a list of an empty entry and a bare one", "[{}, {\"id\": \"a\", \"name\": \"A\", \"enabled\": true}]"],
  ["an object of an empty entry and a null one", "{\"a\": {}, \"b\": null}"],
];

/** Every file a store keeps, by the registry: a DataStore's file, and a keyed
 *  store's old single file (its per-service files are in INNER below). */
const FILES = allStores()
  .map((s) => s.filename)
  .sort();

/** The kinds each store reads, by the registry: a seeded file of one of them
 *  is never moved aside, whatever it holds. A keyed store declares none; its
 *  old single file is split or set aside as `.migrated`, never `.corrupt-*`. */
const kindOf = (v: unknown) => (Array.isArray(v) ? "list" : v !== null && typeof v === "object" ? "object" : "other");
const registered = new Map(allStores().map((s) => [s.filename, s]));
const keeps = (file: string, json: string) => (registered.get(file)!.jsonKinds ?? []).some((k) => k === "other" || k === kindOf(JSON.parse(json)));

/**
 * DataStore files no plain boot reads: a file of the wrong kind in one is moved
 * aside on its first read, which an empty install never makes. Every other
 * DataStore file of the wrong kind must be moved aside at boot, and the wait
 * below holds the server up until its copy and the line naming it are both in.
 * Sorted, one per line, with what reads it.
 */
const NOT_READ_AT_BOOT = [
  "baptism-triggers.json", // a baptism moment in a live plan
  "kiosk-devices.json", // a kiosk's discovery probe or its routes
  "layout-groups.json", // the layout library's routes
  "layout-templates.json", // the layout library's routes
  "presets.json", // a slot preset applied, listed or saved
  "servicecue-config.json", // the ServiceCue routes and a publish
  "servicecue-layouts.json", // the ServiceCue routes, a view export or import
  "servicecue-roles.json", // the ServiceCue routes, a layout migration
  "stageplot-drafts.json", // the stage plot editor's routes
  "update-notices.json", // an update applied or announced
  "video-ffmpeg.json", // the video routes
];

/** Of those, the ones something outside the test can read during a boot: a
 *  kiosk on the LAN probing for a server, an update check finding a release.
 *  Either may move the file aside, so these are never held to "not moved".
 *  Sorted, one per line. */
const READ_FROM_OUTSIDE = [
  "kiosk-devices.json",
  "update-notices.json",
];

/** The registry says a boot moves this file aside: a DataStore that does not
 *  keep its kind, read at boot. A per-service file of a keyed store is not a
 *  registered file, and is never expected to move. */
const movesAside = (c: Case) => registered.get(c.file)?.kind === "file" && !keeps(c.file, c.json) && !NOT_READ_AT_BOOT.includes(c.file);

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
  "bar-config.json holding an object of an empty entry and a null one",
  "history-repairs.json holding an object it does not expect",
  "history-repairs.json holding an object of an empty entry and a null one",
  "messages.json holding an object it does not expect",
  "messages.json holding an object of an empty entry and a null one",
  "service-timeline.json holding an object it does not expect",
  "settings.json holding an object it does not expect",
  "settings.json holding an object of an empty entry and a null one",
  "slots.json holding a list",
  "slots.json holding a list of an empty entry and a bare one",
  "slots.json holding an object it does not expect",
  "slots.json holding an object of an empty entry and a null one",
  "spl-history.json holding an object it does not expect",
  "views.json holding a list",
  "views.json holding a list of an empty entry and a bare one",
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
  /** Why the second boot (run where the first set a copy aside) did not start
   *  and serve /api/state, or null when it did or was not run. */
  againFailed: string | null;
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
  // that line, since a store read after the server listens says it late. Where
  // the file must be moved aside, wait for the copy too: before the store reads
  // there is no copy, and "every copy is named" holds over none of them.
  const base = path.basename(c.file);
  const mustMove = movesAside(c);
  const named = (output: string) => {
    const corrupt = copiesOf(dir, c.file).filter((f) => f.includes(".corrupt-"));
    return (corrupt.length > 0 || !mustMove) && corrupt.every((f) => output.includes(`Moved aside to ${f}`));
  };
  const booted = await bootServer(dir, 120_000, named);
  const added = copiesOf(dir, c.file);
  let addedAgain: string[] = [];
  let againFailed: string | null = null;
  // Boot again only where the first boot set a copy aside: a copy made on
  // every start fills the data dir on a box that restarts nightly. Not
  // settled: a store finding its file gone says nothing, so there is no line to
  // wait on, and a second copy set by a store read after the server listens can
  // land after this kill.
  if (booted.ended === "listening" && added.length > 0) {
    const again = await bootServer(dir, 120_000);
    // A start that set a copy aside must leave a data dir the next start runs on.
    if (again.ended !== "listening" || again.stateStatus !== 200) againFailed = `the next start ended ${again.ended}, /api/state ${again.stateStatus}:\n${again.output.slice(-1500)}`;
    addedAgain = copiesOf(dir, c.file).filter((f) => !added.includes(f));
  }
  const wrongKind = booted.output.includes(`[data-store] ${base} holds `);
  const corrupt = added.filter((f) => f.includes(".corrupt-"));
  const keptAside = corrupt.length > 0 && corrupt.every((f) => bytesOf(path.join(path.dirname(target), f)) === before && booted.output.includes(`[data-store] ${base} holds `) && booted.output.includes(`Moved aside to ${f}`));
  return { booted, wrongKind, changed: bytesOf(target) !== before, keptAside, corrupt, added, addedAgain, againFailed };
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
  ["a followed team that is null or empty", "scores-favourites.json", (j) => ({ ...j, favourites: [null, {}] }), 0],
  ["a host name accepted or dismissed that is null or empty", "host-names.json", (j) => ({ ...j, accepted: [null, {}], dismissed: [null, {}] }), 0],
  ["a message group that is null or empty", "messaging.json", (j) => ({ ...j, groups: [null, {}] }), 0],
  ["a patch sheet that is null or empty", "patch.json", (j) => ({ ...j, sheets: [null, {}] }), 0],
  ["a per-service arrival record that is null", "attendance-history/100-200-0900.json", () => null, 0],
  ["a screen that is null or empty", "settings.json", (j) => ({ ...j, outputs: [...(j.outputs ?? []), null, {}] }), 0],
  ["a per-service timeline that is null", "service-timeline/100-200-0900.json", () => null, 0],
  ["a slot list that is not a list", "slots.json", (j) => ({ ...j, defaults: { ...j.defaults, "display-1": { "100": "x" }, b2: 5 }, overrides: { "display-1": { "200": 7 } } }), 0],
  ["a slot that is null, with a service type selected", "slots.json", (j) => ({ ...j, defaults: { ...j.defaults, "display-1": { "100": [null] } } }), 0],
  ["a view's layout object that is null", "views.json", (j) => [...(j as unknown as unknown[]), customView([null])], 0],
  ["a stage plot venue, plot or background that is null or empty", "stageplots.json", (j) => ({ ...j, venues: [null, {}], plots: [null, {}], backgrounds: [null, {}] }), 0],
  ["a video feed that is null or empty", "video-feeds.json", (j) => ({ ...j, feeds: [null, {}] }), 0],
  ["a video feed whose player or address the page cannot build", "video-feeds.json", (j) => ({ ...j, feeds: [{ id: "e", name: "E", source: { kind: "embed" } }, { id: "r", name: "R", source: { kind: "embed", player: "resi", ref: "not an address" } }, { id: "x", name: "X", source: { kind: "external" } }] }), 0],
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
      assert.equal(o.againFailed, null, "the next start did not start");
      assert.deepEqual(o.addedAgain, [], "the next start set aside another copy");
    });
  }
});

/**
 * The screens and the views are rebuilt from the legacy displays on a first run,
 * which writes both files whole. A list whose every entry is kept aside reads as
 * empty, and must not be taken for a first run: the views (or the screens) the
 * operator made would be replaced by the default Display 1. Each case boots a
 * settled install holding the operator's three views and screens, with one of
 * the two lists all unreadable.
 */
describe("a list all of whose entries are kept aside is not a first run", { timeout: 300_000 }, () => {
  // Each view's layout holds an object each once-only pass would change: a legacy
  // #191919 card (card grounds) and an 8% hairline (the card border).
  const LAYOUT = {
    version: 1,
    canvas: { width: 1920, height: 1080 },
    objects: [
      { id: "card", x: 0, y: 0, w: 0.5, h: 0.5, z: 1, config: { type: "text" }, style: { background: "#191919", borderColor: "rgba(255,255,255,0.10)" } },
      { id: "line", x: 0.5, y: 0, w: 0.5, h: 0.5, z: 1, config: { type: "text" }, style: { borderColor: "rgba(255,255,255,0.08)" } },
    ],
  };
  const VIEWS = ["Left", "Centre", "Right"].map((name, i) => ({ id: `v${i + 1}`, name, kind: "custom", surface: "display", createdAt: "", layout: LAYOUT }));
  const SCREENS = VIEWS.map((v, i) => ({ id: `${i + 1}`, name: v.name, viewId: v.id }));
  const CASES: [string, unknown[], unknown[]][] = [
    ["screens with no id", VIEWS, SCREENS.map(({ id: _id, ...s }) => s)],
    ["views with no id", VIEWS.map(({ id: _id, ...v }) => v), SCREENS],
  ];
  for (const [what, views, outputs] of CASES) {
    it(`every one of the ${what}: the operator's views and screens are left as they are`, { timeout: 300_000 }, async () => {
      const from = await settledInstall();
      const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-shapes-"));
      dirs.push(dir);
      for (const f of readdirSync(from)) if (f.endsWith(".json")) copyFileSync(path.join(from, f), path.join(dir, f));
      const settings = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as Json;
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ ...settings, outputs }, null, 2));
      writeFileSync(path.join(dir, "views.json"), JSON.stringify(views, null, 2));
      const booted = await bootServer(dir, 120_000);
      assert.equal(booted.ended, "listening", `did not start:\n${booted.output.slice(-3000)}`);
      // Other start-up passes may add a view (Home): every one of these stays as it was.
      const after = (JSON.parse(readFileSync(path.join(dir, "views.json"), "utf8")) as unknown[]).map((v) => JSON.stringify(v));
      for (const v of views) assert.ok(after.includes(JSON.stringify(v)), `views.json lost or changed ${JSON.stringify(v)}:\n${after.join("\n")}`);
      assert.ok(!after.some((v) => v.includes('"Display 1"')), "the first-run Display 1 was written");
      assert.deepEqual((JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as Json).outputs, outputs, "the screens were rewritten");
      assert.ok(!booted.output.includes("legacy display(s)"), "the first-run migration ran");
    });
  }

  /**
   * Start-up never replaces screens or views it did not create. Every pair of a
   * views.json state and a settings.json state, booted twice: a file set aside as
   * corrupt on the first boot is missing on the second, which is where the
   * screens used to be replaced. Sorted, one per line.
   */
  const SCREENS_HELD = VIEWS.slice(0, 2).map((v, i) => ({ id: `${i + 1}`, name: v.name, viewId: v.id }));
  const KEPT_VIEW = { name: "No id", kind: "custom" };
  const VIEWS_FILE: [string, string | null][] = [
    ["corrupt", "[{ not json"],
    ["empty, 0 bytes", ""],
    ["holding no views, []", "[]"],
    ["holding only a view kept aside", JSON.stringify([KEPT_VIEW])],
    ["holding the operator's views", JSON.stringify(VIEWS)],
    ["missing", null],
  ];
  const SETTINGS_FILE: [string, (settled: Json) => string | null][] = [
    ["corrupt", () => "{ not json"],
    ["from before views (displays only)", () => JSON.stringify({ displays: [{ id: "display-1", name: "Lobby", kind: "slots" }, { id: "display-2", name: "Stage", kind: "slots" }] })],
    ["holding no outputs key", ({ outputs: _o, ...rest }) => JSON.stringify(rest)],
    ["holding outputs: []", (j) => JSON.stringify({ ...j, outputs: [] })],
    ["holding screens", (j) => JSON.stringify({ ...j, outputs: SCREENS_HELD })],
    ["missing", () => null],
  ];
  for (const [views, viewsFile] of VIEWS_FILE) {
    for (const [settingsWhat, settingsFile] of SETTINGS_FILE) {
      it(`views.json ${views}, settings.json ${settingsWhat}: two starts replace nothing they did not create`, { timeout: 300_000 }, async () => {
        const from = await settledInstall();
        const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-pairs-"));
        dirs.push(dir);
        for (const f of readdirSync(from)) if (f.endsWith(".json")) copyFileSync(path.join(from, f), path.join(dir, f));
        const settled = JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as Json;
        const write = (file: string, body: string | null) => (body === null ? rmSync(path.join(dir, file), { force: true }) : writeFileSync(path.join(dir, file), body));
        // The operator's views beside the Home a settled install has, so no pass has a reason to write.
        const home = (JSON.parse(readFileSync(path.join(from, "views.json"), "utf8")) as Json[]).filter((x) => x.id === "home");
        write("views.json", viewsFile === JSON.stringify(VIEWS) ? JSON.stringify([...VIEWS, ...home], null, 2) : viewsFile);
        const viewsBytes = existsSync(path.join(dir, "views.json")) ? readFileSync(path.join(dir, "views.json"), "utf8") : null;
        write("settings.json", settingsFile(settled));
        const viewsNow = () => (existsSync(path.join(dir, "views.json")) ? (JSON.parse(readFileSync(path.join(dir, "views.json"), "utf8")) as Json[]) : null);
        const outputsNow = () => {
          try {
            return (JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as Json).outputs as unknown;
          } catch {
            return "unreadable";
          }
        };
        const copyHolds = (file: string, bytes: string) => copiesOf(dir, file).some((c) => c.includes(".corrupt-") && readFileSync(path.join(dir, c), "utf8") === bytes);
        for (const boot of [1, 2]) {
          const booted = await bootServer(dir, 120_000);
          const at = `after start ${boot}`;
          assert.equal(booted.ended, "listening", `${at}: did not start:\n${booted.output.slice(-3000)}`);
          const v = viewsNow();
          // A pre-views settings.json beside them is an old install whose once-only passes are
          // owed: they restyle the views, so the views are checked by id and name there.
          const owed = settingsWhat.startsWith("from before views");
          if (viewsFile === JSON.stringify(VIEWS)) for (const view of VIEWS) assert.ok(v?.some((x) => (owed ? x.id === view.id && x.name === view.name : JSON.stringify(x) === JSON.stringify(view))), `${at}: views.json lost or changed ${view.name}: ${JSON.stringify(v)}`);
          // Byte for byte where the operator's views existed, settings.json lost or not.
          if (viewsFile === JSON.stringify(VIEWS) && !owed) {
            assert.equal(readFileSync(path.join(dir, "views.json"), "utf8"), viewsBytes, `${at}: views.json was rewritten`);
          }
          if (viewsFile === JSON.stringify([KEPT_VIEW])) assert.ok(v?.some((x) => JSON.stringify(x) === JSON.stringify(KEPT_VIEW)), `${at}: the kept view is gone: ${JSON.stringify(v)}`);
          if (settingsWhat === "holding screens") assert.deepEqual(outputsNow(), SCREENS_HELD, `${at}: the screens were replaced`);
          if (settingsWhat === "corrupt") assert.ok(copyHolds("settings.json", "{ not json"), `${at}: no copy holds the corrupt settings.json`);
          if (viewsFile === "[{ not json" || viewsFile === "") {
            assert.ok(copyHolds("views.json", viewsFile), `${at}: no copy holds the corrupt views.json`);
            // The first start skips (the copy is the operator's to recover), and says so.
            if (boot === 1) {
              assert.ok(!v?.some((x) => x.name === "Display 1"), `${at}: a first run wrote Display 1 beside a views.json set aside as corrupt`);
              assert.ok(booted.output.includes("[stage-controller] views.json was set aside as corrupt; start-up migrations of views and screens skipped"), `${at}: the skip was not said`);
            }
          }
        }
        // A true first run (nothing stored on either side) still sets up.
        const fresh = viewsFile === null || viewsFile === "[]" || viewsFile === "" || viewsFile === "[{ not json";
        if (fresh && settingsWhat !== "holding screens") {
          const names = (viewsNow() ?? []).map((x) => x.name);
          assert.ok(settingsWhat.startsWith("from before views") ? names.includes("Lobby") && names.includes("Stage") : names.includes("Display 1"), `a first run did not set up: ${JSON.stringify(names)}`);
        }
      });
    }
  }
});

/**
 * An entry its store cannot use, beside one it can, in a list read at boot. Each
 * stopped every start (an OSC target, wireless connection or RossTalk target
 * with no config), or was dropped by the next save (a null rule, a colour that
 * is not text). The server must start with the good entry in use and the bad one
 * not, name the bad one once on its store's line, and write it back where it
 * was when the good one is edited through the API. Sorted, one per line: [what,
 * file, entries, the list route and its ids, the edit, what the file holds
 * after it].
 */
const G = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const RULE = { id: "r1", name: "Good", enabled: false, trigger: { id: "pco.item-change", params: {} }, action: { id: "companion.press", params: {} }, conditions: [], cooldownSec: 0, oncePerService: false };
type Edit = { method: string; path: string; body: unknown };
const KEPT_AT_BOOT: [string, string, unknown[], [string, (j: any) => string[]], Edit, (entries: any[]) => unknown[]][] = [
  ["a RossTalk target with no config", "rosstalk-targets.json",
    [{ id: G, name: "Good", enabled: false, config: { host: "192.0.2.10" } }, { id: B, name: "NoConfig", enabled: true }],
    ["/api/rosstalk/targets", (j) => j.targets.map((t: Json) => t.id)], { method: "PATCH", path: `/api/rosstalk/targets/${G}`, body: { name: "Renamed" } },
    ([g, b]) => [{ ...g, name: "Renamed" }, b]],
  ["a colour that is not text", "saved-colors.json",
    ["#112233", 42],
    ["/api/state", (j) => j.savedColors], { method: "POST", path: "/api/saved-colors", body: { color: "#445566", keep: true } },
    ([g, b]) => ["#445566", b, g]],
  ["a rule that is null", "automation-rules.json",
    [RULE, null],
    ["/api/automation/rules", (j) => (j.rules ?? j).filter((r: Json) => !String(r.id).startsWith("builtin")).map((r: Json) => r.id)], { method: "PATCH", path: "/api/automation/rules/r1", body: { name: "Renamed" } },
    ([g, b]) => [{ ...g, name: "Renamed" }, b]],
  ["a wireless connection with no config", "wireless-connections.json",
    [{ id: G, name: "Good", providerId: "none", enabled: false, config: { host: "192.0.2.10" } }, { id: B, name: "NoConfig", providerId: "none", enabled: false }],
    ["/api/wireless/connections", (j) => j.map((c: Json) => c.id)], { method: "PATCH", path: `/api/wireless/connections/${G}`, body: { name: "Renamed" } },
    ([g, b]) => [{ ...g, name: "Renamed" }, b]],
  ["an OSC target with no config", "osc-targets.json",
    [{ id: G, name: "Good", enabled: false, offMeansOff: true, config: { host: "192.0.2.10", port: 53000 } }, { id: B, name: "NoConfig", enabled: false, offMeansOff: true }],
    ["/api/osc/targets", (j) => j.map((t: Json) => t.id)], { method: "PATCH", path: `/api/osc/targets/${G}`, body: { name: "Renamed" } },
    ([g, b]) => [{ ...g, name: "Renamed" }, b]],
];

describe("an entry its store cannot use, beside one it can, at boot", { timeout: 300_000 }, () => {
  for (const [what, file, entries, [route, ids], edit, after] of KEPT_AT_BOOT) {
    it(`${what} (${file}): starts, serves the good one only, names the bad one once, and a save keeps it in place`, { timeout: 300_000 }, async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "stage-boot-kept-"));
      dirs.push(dir);
      writeFileSync(path.join(dir, file), JSON.stringify(entries, null, 2));
      let served: string[] = [];
      let edited = 0;
      const booted = await bootServer(dir, 120_000, undefined, { whileUp: async (port) => {
        served = ids(await (await fetch(`http://127.0.0.1:${port}${route}`)).json());
        const r = await fetch(`http://127.0.0.1:${port}${edit.path}`, { method: edit.method, headers: { "content-type": "application/json" }, body: JSON.stringify(edit.body) });
        edited = r.status;
        assert.ok(r.ok, `${edit.method} ${edit.path} answered ${r.status}: ${await r.text()}`);
      } });
      assert.equal(booted.ended, "listening", `did not start:\n${booted.output.slice(-3000)}`);
      const good = entries[0] as Json | string;
      assert.deepEqual(served, [typeof good === "string" ? good : good.id], `${route} served the wrong entries`);
      assert.ok(edited >= 200 && edited < 300);
      const lines = booted.output.split("\n").filter((l) => l.includes(`${file}: skipped 1 entry(s) no reader can use`));
      assert.equal(lines.length, 1, `the skip was not said exactly once:\n${booted.output.slice(-3000)}`);
      assert.match(lines[0]!, /entry 2/);
      assert.deepEqual(JSON.parse(readFileSync(path.join(dir, file), "utf8")), after(entries), "the save did not write the bad entry back where it was");
    });
  }
});

describe("every store file, holding a shape no reader expects, at boot", { timeout: 900_000 }, () => {
  it("the registry is read: this is not an empty table", () => {
    // Floor only: the registry test owns the exact list of stores.
    assert.ok(FILES.length >= 30, `only ${FILES.length} store files: ${FILES.join(", ")}`);
    assert.deepEqual(READ_FROM_OUTSIDE.filter((f) => !NOT_READ_AT_BOOT.includes(f)), [], "READ_FROM_OUTSIDE names a store not in NOT_READ_AT_BOOT");
  });

  // Its own limit: the runner's per-test default (two minutes) is shorter than
  // this table takes under a full suite's load.
  it("starts, serves /api/state, moves a wrong-kind file aside whole, and sets at most one copy aside, once", { timeout: 900_000 }, async () => {
    const cases: Case[] = FILES.flatMap((file) => [
      ...VALUES.map(([what, json]) => ({ file, what, json })),
      ...ENTRY_VALUES.filter(([, json]) => keeps(file, json)).map(([what, json]) => ({ file, what, json })),
    ]);
    const outcomes = await pool(cases, 2, (c) => run(c));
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
      if (o.corrupt.length === 0 && movesAside(c)) failures.push(`${name}: not moved aside, though its store does not keep that kind and is read at boot (or list it in NOT_READ_AT_BOOT, saying what reads it)`);
      if (o.corrupt.length > 0 && !o.keptAside) failures.push(`${name}: moved aside to ${o.corrupt.join(", ")} without the line that says it held the wrong kind and names the copy`);
      if (o.changed && !o.wrongKind) rewritten.push(name);
      if (o.added.length > 1) failures.push(`${name}: set aside ${o.added.length} copies: ${o.added.join(", ")}`);
      if (o.againFailed) failures.push(`${name}: ${o.againFailed.slice(0, 300)}`);
      if (o.addedAgain.length > 0) failures.push(`${name}: the next start set aside another: ${o.addedAgain.join(", ")}`);
    });
    // A listed store a plain boot does read after all moves every wrong-kind
    // file aside: it comes off the list, so the wait covers it. So does a name
    // with no wrong-kind case here, a store renamed or gone.
    const readAfterAll = NOT_READ_AT_BOOT.filter((file) => !READ_FROM_OUTSIDE.includes(file)).filter((file) => {
      const wrongKind = outcomes.filter((_, i) => cases[i]!.file === file && !keeps(file, cases[i]!.json));
      return wrongKind.every((o) => o.corrupt.length > 0);
    });
    assert.deepEqual(failures, []);
    assert.deepEqual(readAfterAll, [], "read at boot after all, or no longer a store: take these off NOT_READ_AT_BOOT");
    assert.deepEqual(rewritten.sort(), REWRITTEN, "the right-kind files a start rewrote are not the ones listed");
  });
});

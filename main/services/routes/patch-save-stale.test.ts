// POST /api/patch replaces the whole file, so a save from a page that loaded an older copy would
// silently put back what another window changed since. A save carries `base`, the updatedAt of
// the file the page loaded; one older than the stored file is refused 409 `stale` and writes
// nothing. A save with no base (a client from before the field) still saves, said once on [patch].

import assert from "node:assert/strict";
import { test } from "node:test";
import { recordConsole } from "../fixtures/console-record.js";
import { tempDataDir } from "../fixtures/temp-data-dir.js";

const heard = recordConsole();
tempDataDir("patch-stale-");

const { callRoute } = await import("./route-harness.js");
const { serviceCueRoutes } = await import("./servicecue-routes.js");
const { patchStore } = await import("../patch-store.js");
type PatchFile = import("../../types/patch.js").PatchFile;

/** What the route said at warn, read afresh: the recorder goes on growing. */
const lines = () => heard.text("warn");

const file = (name: string, updatedAt = ""): PatchFile => ({
  updatedAt,
  sheets: [{ id: "main", name, kind: "analog", devices: [], endpoints: [], variants: [], assignments: { byServiceType: {}, byPlan: {} } }],
});

const post = (body: Record<string, unknown>) => callRoute(serviceCueRoutes, "/api/patch", { method: "POST", body });

test("two saves from the same base: the second is refused 409 stale and the file holds the first", async () => {
  const loaded = await patchStore.save(file("Loaded"));
  const base = loaded.updatedAt;

  const a = await post({ file: file("Window A", base), base });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  const b = await post({ file: file("Window B", base), base });
  assert.equal(b.status, 409, `the second save from the same base was not refused: ${JSON.stringify(b.json)}`);
  assert.equal((b.json as { code?: string }).code, "stale");
  assert.equal((await patchStore.load()).sheets[0]!.name, "Window A", "the stale save overwrote the newer one");
  assert.ok(lines().some((l) => l.startsWith("[patch]") && /stale|older/i.test(l)), `the refusal is said on [patch]: ${lines().join(" / ")}`);
});

test("two saves from the same base sent at once: exactly one lands", async () => {
  const loaded = await patchStore.save(file("Loaded"));
  const base = loaded.updatedAt;
  const [a, b] = await Promise.all([post({ file: file("One", base), base }), post({ file: file("Two", base), base })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const landed = a.status === 200 ? "One" : "Two";
  assert.equal((await patchStore.load()).sheets[0]!.name, landed);
});

test("a save from the current base saves", async () => {
  const loaded = await patchStore.save(file("Loaded"));
  const r = await post({ file: file("Next", loaded.updatedAt), base: loaded.updatedAt });
  assert.equal(r.status, 200);
  assert.equal((await patchStore.load()).sheets[0]!.name, "Next");
});

test("an empty base, a page loaded before the patch was ever saved, is refused once a save has stamped it", async () => {
  await patchStore.save(file("Saved since"));
  const r = await post({ file: file("From the seed"), base: "" });
  assert.equal(r.status, 409, "an empty base was waved through as a page without one");
  assert.equal((await patchStore.load()).sheets[0]!.name, "Saved since");
});

test("a save with no base saves, for a client from before the field, and is said once, in words that fit any client", async () => {
  heard.lines.length = 0;
  await patchStore.save(file("Newer"));
  const r1 = await post({ file: file("Old page") });
  const r2 = await post({ file: file("Old page again") });
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal((await patchStore.load()).sheets[0]!.name, "Old page again");
  const said = lines().filter((l) => l.startsWith("[patch]") && /without base/.test(l));
  assert.equal(said.length, 1, lines().join(" / "));
  // An API client (Companion, a script, Home Assistant) is not a page: the line names the missing field and says the client may be out of date.
  assert.doesNotMatch(said[0]!, /page|older build/);
  assert.match(said[0]!, /updatedAt/);
  assert.match(said[0]!, /client may be out of date/);
});

test("a base that is not text is refused 400 and saves nothing", async () => {
  await patchStore.save(file("Kept"));
  const r = await post({ file: file("Bad base"), base: 5 });
  assert.equal(r.status, 400);
  assert.equal((await patchStore.load()).sheets[0]!.name, "Kept");
});

// ---- sheet names: a save may not introduce a duplicate, but may keep one already stored ----

const sheets = (...names: string[]): PatchFile => ({
  updatedAt: "",
  sheets: names.map((name, i) => ({ id: `s${i}`, name, kind: "custom", devices: [], endpoints: [], variants: [], assignments: { byServiceType: {}, byPlan: {} } })),
});

test("a stored file with two sheets of one name: an unrelated edit saves, and the kept duplicate is said once", async () => {
  heard.lines.length = 0;
  await patchStore.update(() => sheets("Dante", "Dante", "Analog")); // as an older build stored it, past save()'s check
  const edited = sheets("Dante", "Dante", "Analog edited");
  const r1 = await post({ file: edited });
  const r2 = await post({ file: edited });
  assert.equal(r1.status, 200, `an install already holding a duplicate could not save: ${JSON.stringify(r1.json)}`);
  assert.equal(r2.status, 200);
  assert.equal((await patchStore.load()).sheets[2]!.name, "Analog edited");
  assert.equal(lines().filter((l) => l.startsWith("[patch]") && l.includes('"Dante"')).length, 1, lines().join(" / "));
});

test("renaming a third sheet to a name already held twice is refused", async () => {
  await patchStore.update(() => sheets("Dante", "Dante", "Analog")); // as an older build stored it, past save()'s check
  const r = await post({ file: sheets("Dante", "Dante", "Dante") });
  assert.equal(r.status, 400);
  assert.match((r.json as { error: string }).error, /"Dante"/);
  assert.equal((await patchStore.load()).sheets[2]!.name, "Analog");
});

test("turning a unique name into a duplicate is refused", async () => {
  await patchStore.save(sheets("Dante", "Analog"));
  const r = await post({ file: sheets("Dante", " Dante") });
  assert.equal(r.status, 400);
  assert.equal((await patchStore.load()).sheets[1]!.name, "Analog");
});
